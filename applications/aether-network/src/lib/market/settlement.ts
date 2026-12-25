import {
  Connection,
  PublicKey,
  Transaction,
  type Keypair,
} from "@solana/web3.js";
import {
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  getMint,
} from "@solana/spl-token";
import { eq } from "drizzle-orm";
import { getAgent } from "@/lib/agents/registry";
import { config, DEVNET_USDC_MINT, TAKE_RATE, isLiveSolari } from "@/lib/config";
import { getDb, schema, withTransaction } from "@/lib/db";
import { emit } from "@/lib/events";
import { verifiedAttempt } from "@/lib/market/attempts";
import { EscrowError, transitionEscrow } from "@/lib/market/escrow";
import { getWallet, keypairFromWallet } from "@/lib/market/wallets";
import { nowMs, round2 } from "@/lib/utils";

export class SettlementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettlementError";
  }
}

export function splitBounty(bountyUsdc: number) {
  const take = round2(bountyUsdc * TAKE_RATE);
  const payout = round2(bountyUsdc - take);
  return { payout, take, takeRate: TAKE_RATE };
}

function ledgerForTask(taskId: string) {
  return getDb()
    .select()
    .from(schema.ledger)
    .where(eq(schema.ledger.taskId, taskId))
    .all();
}

function existingPayout(taskId: string) {
  return ledgerForTask(taskId).find((row) => row.type === "payout") ?? null;
}

function existingRefund(taskId: string) {
  return ledgerForTask(taskId).find((row) => row.type === "refund") ?? null;
}

export async function settleTask(taskId: string) {
  const db = getDb();
  const task = db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId))
    .get();
  if (!task) throw new SettlementError(`task ${taskId} missing`);

  const already = existingPayout(taskId);
  if (already) {
    return {
      payout: already.amount,
      take: ledgerForTask(taskId).find((row) => row.type === "take")?.amount ?? 0,
      simulated: Boolean(already.simulated),
      txSig: already.txSig,
    };
  }

  if (task.escrowStatus === "refunded") {
    throw new SettlementError(`task ${taskId} escrow already refunded`);
  }
  if (task.escrowStatus !== "locked" && task.escrowStatus !== "released") {
    throw new SettlementError(
      `task ${taskId} escrow is ${task.escrowStatus}, expected locked`,
    );
  }

  const verified = verifiedAttempt(taskId);
  if (!verified) {
    throw new SettlementError(
      `task ${taskId} has no verified attempt; refusing unverified settlement`,
    );
  }
  if (task.status !== "complete") {
    throw new SettlementError(`task ${taskId} is ${task.status}, not complete`);
  }

  const { payout, take } = splitBounty(task.bountyUsdc);
  const treasury = getWallet("treasury");
  const network = getWallet("network");
  const agent = getAgent(verified.agentId);
  const workerWallet = getWallet(verified.agentId);
  const payoutAddress = workerWallet?.pubkey ?? agent?.payoutAddress ?? null;
  if (!treasury || !network || !payoutAddress) {
    throw new SettlementError("marketplace wallets are not seeded");
  }
  const workerId = workerWallet?.id ?? verified.agentId;

  const liveFunded = Boolean(task.isLiveFunded);
  const onchain = await tryUsdcTransfer({
    from: keypairFromWallet("treasury"),
    to: payoutAddress,
    amount: payout,
  });

  if (liveFunded && !onchain.ok) {
    throw new SettlementError(
      `live settlement failed for task ${taskId}: on-chain USDC transfer did not land; escrow remains locked`,
    );
  }

  const simulated = liveFunded ? 0 : onchain.ok ? 0 : 1;
  const createdAt = nowMs();

  try {
    withTransaction(() => {
      const current = db
        .select()
        .from(schema.tasks)
        .where(eq(schema.tasks.id, taskId))
        .get();
      if (!current) throw new SettlementError(`task ${taskId} missing`);
      if (current.escrowStatus === "refunded") {
        throw new SettlementError(
          `task ${taskId} escrow refunded before settlement committed`,
        );
      }
      if (existingPayout(taskId)) return;
      if (current.escrowStatus !== "locked") {
        throw new SettlementError(
          `task ${taskId} escrow is ${current.escrowStatus}, expected locked`,
        );
      }
      if (!verifiedAttempt(taskId)) {
        throw new SettlementError(
          `task ${taskId} lost verified attempt before settlement committed`,
        );
      }

      db.insert(schema.ledger)
        .values({
          id: crypto.randomUUID(),
          type: "payout",
          amount: payout,
          fromWallet: treasury.pubkey,
          toWallet: payoutAddress,
          taskId,
          simulated,
          txSig: onchain.signature,
          note: `90% bounty to ${workerId}`,
          createdAt,
        })
        .run();

      db.insert(schema.ledger)
        .values({
          id: crypto.randomUUID(),
          type: "take",
          amount: take,
          fromWallet: treasury.pubkey,
          toWallet: network.pubkey,
          taskId,
          simulated,
          txSig: onchain.signature,
          note: "10% network take-rate",
          createdAt,
        })
        .run();

      db.insert(schema.ledger)
        .values({
          id: crypto.randomUUID(),
          type: "credit",
          amount: take,
          fromWallet: network.pubkey,
          toWallet: network.pubkey,
          taskId,
          simulated: 1,
          txSig: null,
          note: "Solari credit top-up from take-rate",
          createdAt,
        })
        .run();

      const networkNow = getWallet("network");
      if (!networkNow) throw new SettlementError("network wallet missing");
      db.update(schema.wallets)
        .set({
          solariCredits: networkNow.solariCredits + take,
          withdrawable: networkNow.withdrawable + take,
        })
        .where(eq(schema.wallets.id, "network"))
        .run();

      transitionEscrow(taskId, "locked", "released");
    });
  } catch (error) {
    if (existingPayout(taskId)) {
      const payoutRow = existingPayout(taskId)!;
      return {
        payout: payoutRow.amount,
        take:
          ledgerForTask(taskId).find((row) => row.type === "take")?.amount ?? 0,
        simulated: Boolean(payoutRow.simulated),
        txSig: payoutRow.txSig,
      };
    }
    if (isUniqueConstraint(error)) {
      const payoutRow = existingPayout(taskId);
      if (payoutRow) {
        return {
          payout: payoutRow.amount,
          take:
            ledgerForTask(taskId).find((row) => row.type === "take")?.amount ?? 0,
          simulated: Boolean(payoutRow.simulated),
          txSig: payoutRow.txSig,
        };
      }
    }
    throw error;
  }

  emit(
    "info",
    simulated
      ? `Settled ${task.title} on the Simulated ledger (+${take} credits)`
      : `Settled ${task.title} on devnet USDC (+${take} credits)`,
    { taskId, payout, take, simulated: Boolean(simulated) },
  );

  return { payout, take, simulated: Boolean(simulated), txSig: onchain.signature };
}

export function refundTask(taskId: string, reason = "escrow refund") {
  const db = getDb();
  const task = db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId))
    .get();
  if (!task) throw new SettlementError(`task ${taskId} missing`);

  const already = existingRefund(taskId);
  if (already || task.escrowStatus === "refunded") {
    return already;
  }
  if (task.escrowStatus === "released" || existingPayout(taskId)) {
    throw new SettlementError(
      `task ${taskId} already settled; refund refused`,
    );
  }
  if (task.escrowStatus !== "locked") {
    throw new SettlementError(
      `task ${taskId} escrow is ${task.escrowStatus}, expected locked`,
    );
  }
  if (task.isLiveFunded) {
    throw new SettlementError(
      `live refund failed for task ${taskId}: on-chain USDC refund is required; escrow remains locked`,
    );
  }

  const treasury = getWallet("treasury");
  if (!treasury) throw new SettlementError("treasury wallet missing");

  try {
    withTransaction(() => {
      const current = db
        .select()
        .from(schema.tasks)
        .where(eq(schema.tasks.id, taskId))
        .get();
      if (!current) throw new SettlementError(`task ${taskId} missing`);
      if (current.escrowStatus === "released" || existingPayout(taskId)) {
        throw new SettlementError(
          `task ${taskId} settled before refund committed`,
        );
      }
      if (current.escrowStatus === "refunded" || existingRefund(taskId)) {
        return;
      }
      if (current.escrowStatus !== "locked") {
        throw new SettlementError(
          `task ${taskId} escrow is ${current.escrowStatus}, expected locked`,
        );
      }

      db.insert(schema.ledger)
        .values({
          id: crypto.randomUUID(),
          type: "refund",
          amount: current.bountyUsdc,
          fromWallet: treasury.pubkey,
          toWallet: current.posterWallet ?? treasury.pubkey,
          taskId,
          simulated: 1,
          txSig: null,
          note: reason,
          createdAt: nowMs(),
        })
        .run();

      transitionEscrow(taskId, "locked", "refunded");
      db.update(schema.tasks)
        .set({ status: "failed", updatedAt: nowMs() })
        .where(eq(schema.tasks.id, taskId))
        .run();
    });
  } catch (error) {
    if (existingRefund(taskId)) return existingRefund(taskId);
    throw error;
  }

  emit("info", `Refunded escrow for ${task.title}`, { taskId, reason });
  return existingRefund(taskId);
}

function isUniqueConstraint(error: unknown) {
  const message = String(error);
  return (
    message.includes("UNIQUE constraint failed") ||
    message.includes("ledger_task_type_uidx")
  );
}

async function tryUsdcTransfer(input: {
  from: Keypair;
  to: string;
  amount: number;
}): Promise<{ ok: boolean; signature: string | null }> {
  if (!isLiveSolari() && !process.env.SOLANA_RPC_URL) {
    return { ok: false, signature: null };
  }
  try {
    const connection = new Connection(config.solanaRpcUrl, "confirmed");
    const mint = new PublicKey(DEVNET_USDC_MINT);
    const mintInfo = await getMint(connection, mint);
    const fromAta = getAssociatedTokenAddressSync(mint, input.from.publicKey);
    const toAta = getAssociatedTokenAddressSync(mint, new PublicKey(input.to));
    const balance = await connection.getTokenAccountBalance(fromAta);
    const units = Math.round(input.amount * 10 ** mintInfo.decimals);
    if (Number(balance.value.amount) < units) {
      return { ok: false, signature: null };
    }
    const tx = new Transaction().add(
      createTransferInstruction(fromAta, toAta, input.from.publicKey, units),
    );
    const signature = await connection.sendTransaction(tx, [input.from]);
    return { ok: true, signature };
  } catch {
    return { ok: false, signature: null };
  }
}

export function withdrawCredits(amount: number) {
  const network = getWallet("network");
  if (!network) throw new Error("network wallet missing");
  const take = Math.min(amount, network.withdrawable);
  if (take <= 0) throw new Error("nothing withdrawable");
  const db = getDb();
  db.update(schema.wallets)
    .set({
      withdrawable: round2(network.withdrawable - take),
    })
    .where(eq(schema.wallets.id, "network"))
    .run();
  db.insert(schema.ledger)
    .values({
      id: crypto.randomUUID(),
      type: "withdraw",
      amount: take,
      fromWallet: network.pubkey,
      toWallet: network.pubkey,
      taskId: null,
      simulated: 1,
      txSig: null,
      note: "Surplus credits marked withdrawn (Simulated)",
      createdAt: nowMs(),
    })
    .run();
  emit("info", `Withdrew ${take} surplus credits (Simulated)`);
  return take;
}

export { EscrowError };
