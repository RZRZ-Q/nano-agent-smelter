import {
  BudgetLedgerToken,
  SessionToken,
  type BudgetCallKey,
  type BudgetLedger,
  type BudgetLedgerState,
  type BudgetPolicy,
  type BudgetRates,
  type BudgetRecord,
  type BudgetReservationRecord,
  type BudgetSettlementRecord,
  type SessionRecord,
  type TokenUsage,
} from "@smelter/core";
import type { Awaitable, Plugin } from "@smelter/kernel";

export class TaskBudgetLimitError extends Error {
  override name = "TaskBudgetLimitError";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isTokenCount(value: unknown): value is number {
  return isAmount(value) && Number.isSafeInteger(value);
}

export function parseBudgetPolicy(value: unknown): BudgetPolicy {
  if (!isObject(value) || Object.keys(value).some((key) => ![
    "maxRequests", "maxUsd", "maxOutputTokens", "ratesByModel", "rateSource", "verifiedAt",
  ].includes(key)) || !isTokenCount(value.maxRequests) || value.maxRequests === 0
    || !isAmount(value.maxUsd) || !isTokenCount(value.maxOutputTokens) || value.maxOutputTokens === 0
    || !isObject(value.ratesByModel) || Object.keys(value.ratesByModel).length === 0
    || typeof value.rateSource !== "string" || !value.rateSource.trim()
    || typeof value.verifiedAt !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.verifiedAt)
    || !Number.isFinite(Date.parse(value.verifiedAt))
    || new Date(value.verifiedAt).toISOString().slice(0, 10) !== value.verifiedAt) {
    throw new Error("任务预算需要有效的请求、美元和输出上限、模型费率、费率来源及核定日期");
  }

  const ratesByModel = Object.fromEntries(Object.entries(value.ratesByModel).map(([model, rates]) => {
    if (!model.trim() || !isObject(rates) || Object.keys(rates).some((key) => ![
      "input", "cacheRead", "cacheWrite", "output", "explicitZero",
    ].includes(key)) || !isAmount(rates.input) || !isAmount(rates.cacheRead) || !isAmount(rates.output)
      || (rates.cacheWrite !== undefined && !isAmount(rates.cacheWrite))
      || (rates.explicitZero !== undefined && typeof rates.explicitZero !== "boolean")) {
      throw new Error(`模型 ${model} 的任务预算费率无效`);
    }
    const allZero = [rates.input, rates.cacheRead, rates.cacheWrite ?? 0, rates.output].every((rate) => rate === 0);
    if (allZero !== (rates.explicitZero === true)) {
      throw new Error(`模型 ${model} 的 explicitZero 必须与全零费率一致`);
    }
    return [model, {
      input: rates.input,
      cacheRead: rates.cacheRead,
      output: rates.output,
      ...(rates.cacheWrite === undefined ? {} : { cacheWrite: rates.cacheWrite }),
      ...(rates.explicitZero === undefined ? {} : { explicitZero: rates.explicitZero }),
    } satisfies BudgetRates];
  }));

  return {
    maxRequests: value.maxRequests,
    maxUsd: value.maxUsd,
    maxOutputTokens: value.maxOutputTokens,
    ratesByModel,
    rateSource: value.rateSource,
    verifiedAt: value.verifiedAt,
  };
}

type DecimalValue = { int: bigint; exp: number };
const zeroDecimal: DecimalValue = { int: 0n, exp: 0 };

function toDecimal(value: number): DecimalValue {
  if (value === 0) return zeroDecimal;
  const [mantissa, expPart] = value.toString().split(/[eE]/);
  const exp = expPart ? Number(expPart) : 0;
  const dot = mantissa.indexOf(".");
  if (dot < 0) return { int: BigInt(mantissa), exp };
  const frac = mantissa.length - dot - 1;
  return { int: BigInt(mantissa.slice(0, dot) + mantissa.slice(dot + 1)), exp: exp - frac };
}

function addDecimal(left: DecimalValue, right: DecimalValue): DecimalValue {
  if (left.int === 0n) return right;
  if (right.int === 0n) return left;
  if (left.exp === right.exp) return { int: left.int + right.int, exp: left.exp };
  return left.exp > right.exp
    ? { int: left.int * 10n ** BigInt(left.exp - right.exp) + right.int, exp: right.exp }
    : { int: left.int + right.int * 10n ** BigInt(right.exp - left.exp), exp: left.exp };
}

function mulDecimal(left: DecimalValue, right: DecimalValue): DecimalValue {
  if (left.int === 0n || right.int === 0n) return zeroDecimal;
  return { int: left.int * right.int, exp: left.exp + right.exp };
}

function compareDecimal(left: DecimalValue, right: DecimalValue): number {
  const diff = addDecimal(left, { int: -right.int, exp: right.exp }).int;
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
}

function decimalToNumber(value: DecimalValue): number {
  if (value.int === 0n) return 0;
  const digits = value.int.toString();
  if (value.exp >= 0) return Number(`${digits}${"0".repeat(value.exp)}`);
  const shift = -value.exp;
  if (digits.length <= shift) return Number(`0.${"0".repeat(shift - digits.length)}${digits}`);
  return Number(`${digits.slice(0, digits.length - shift)}.${digits.slice(digits.length - shift)}`);
}

export function computeBudgetCost(rates: BudgetRates | undefined, usage: TokenUsage): number | undefined {
  if (!rates) return undefined;
  if (rates.explicitZero) return 0;
  if ([rates.input, rates.cacheRead, rates.cacheWrite ?? 0, rates.output].every((rate) => rate === 0)) return undefined;
  if (usage.cacheWrite > 0 && rates.cacheWrite === undefined) return undefined;
  const total = addDecimal(
    addDecimal(mulDecimal(toDecimal(usage.input), toDecimal(rates.input)), mulDecimal(toDecimal(usage.output), toDecimal(rates.output))),
    addDecimal(mulDecimal(toDecimal(usage.cacheRead), toDecimal(rates.cacheRead)), mulDecimal(toDecimal(usage.cacheWrite), toDecimal(rates.cacheWrite ?? 0))),
  );
  const usd = decimalToNumber({ int: total.int, exp: total.exp - 6 });
  return isAmount(usd) ? usd : undefined;
}

export function lookupBudgetRates(
  policy: BudgetPolicy | undefined, endpointRef: string | undefined, modelRef: string,
): BudgetRates | undefined {
  const rates = policy?.ratesByModel;
  if (!rates) return undefined;
  const endpointKey = endpointRef ? `${endpointRef}:${modelRef}` : undefined;
  if (endpointKey && Object.hasOwn(rates, endpointKey)) return rates[endpointKey];
  return Object.hasOwn(rates, modelRef) ? rates[modelRef] : undefined;
}

type BudgetSettlement = BudgetSettlementRecord & { unissued?: true };

interface BudgetCall {
  reservation: BudgetReservationRecord;
  settlement?: BudgetSettlement;
  terminal?: boolean;
}

interface RootBudget {
  calls: Map<string, BudgetCall>;
  reservationWriteFailed?: boolean;
}

export interface TaskBudgetLedger extends BudgetLedger {
  remainingRequests(rootTaskId: string): number;
  releaseUnissued(key: BudgetCallKey): Promise<void>;
  state(rootTaskId?: string): BudgetLedgerState;
}

function callId(key: BudgetCallKey): string {
  return JSON.stringify([key.sessionId, key.runId, key.callId]);
}

function getRoot(roots: Map<string, RootBudget>, rootTaskId: string): RootBudget {
  let root = roots.get(rootTaskId);
  if (!root) {
    root = { calls: new Map() };
    roots.set(rootTaskId, root);
  }
  return root;
}

function restoreRoots(records: readonly SessionRecord[]): Map<string, RootBudget> {
  const roots = new Map<string, RootBudget>();
  for (const record of records) {
    if (record.type === "budget-reservation") {
      const { calls } = getRoot(roots, record.key.rootTaskId);
      const id = callId(record.key);
      if (calls.has(id)) throw new Error(`预算记录重复预留：${record.key.callId}`);
      calls.set(id, { reservation: record, terminal: true });
    } else if (record.type === "budget-settlement") {
      const call = roots.get(record.key.rootTaskId)?.calls.get(callId(record.key));
      if (!call || call.settlement) throw new Error(`预算记录的结算缺少对应预留：${record.key.callId}`);
      call.settlement = record;
    }
  }
  return roots;
}

function readStateWithExact(roots: Iterable<RootBudget>, policy?: BudgetPolicy): {
  state: BudgetLedgerState;
  occupiedExact: DecimalValue;
} {
  let requests = 0;
  let activeInFlight = 0;
  let unsettledTerminal = 0;
  let reservedUsd = zeroDecimal;
  let settledUsd = zeroDecimal;
  let overrun = false;
  let writeFailed = false;
  const maxUsd = policy === undefined ? undefined : toDecimal(policy.maxUsd);
  for (const root of roots) {
    let rootReservedUsd = zeroDecimal;
    let rootSettledUsd = zeroDecimal;
    for (const { reservation, settlement, terminal } of root.calls.values()) {
      if (settlement?.unissued === true) continue;
      requests++;
      if (settlement) {
        const settled = toDecimal(settlement.usd);
        rootSettledUsd = addDecimal(rootSettledUsd, settled);
        const { usage } = settlement;
        overrun ||= compareDecimal(settled, toDecimal(reservation.usd)) > 0 || usage.output > reservation.outputTokens
          || usage.input + usage.cacheRead + usage.cacheWrite > reservation.inputTokens;
      } else {
        rootReservedUsd = addDecimal(rootReservedUsd, toDecimal(reservation.usd));
        if (terminal) unsettledTerminal++;
        else activeInFlight++;
      }
    }
    reservedUsd = addDecimal(reservedUsd, rootReservedUsd);
    settledUsd = addDecimal(settledUsd, rootSettledUsd);
    overrun ||= maxUsd !== undefined && compareDecimal(addDecimal(rootReservedUsd, rootSettledUsd), maxUsd) > 0;
    writeFailed ||= root.reservationWriteFailed === true;
  }
  const occupiedExact = addDecimal(reservedUsd, settledUsd);
  return {
    occupiedExact,
    state: {
      requests,
      activeInFlight,
      unsettledTerminal,
      reservedUsd: decimalToNumber(reservedUsd),
      settledUsd: decimalToNumber(settledUsd),
      occupiedUsd: decimalToNumber(occupiedExact),
      overrun,
      frozen: overrun || unsettledTerminal > 0 || writeFailed,
    },
  };
}

function readState(roots: Iterable<RootBudget>, policy?: BudgetPolicy): BudgetLedgerState {
  return readStateWithExact(roots, policy).state;
}

export function replayBudgetState(records: readonly SessionRecord[], policy?: BudgetPolicy): BudgetLedgerState {
  return readState(restoreRoots(records).values(), policy);
}

export function replayBudgetRoots(records: readonly SessionRecord[], policy?: BudgetPolicy): Record<string, BudgetLedgerState> {
  const result: Record<string, BudgetLedgerState> = {};
  for (const [rootTaskId, root] of restoreRoots(records)) {
    result[rootTaskId] = readState([root], policy);
  }
  return result;
}

export function createBudgetLedger(options: {
  policy: BudgetPolicy;
  persist?: (record: BudgetRecord) => Awaitable<unknown>;
  initialRecords?: readonly SessionRecord[];
}): TaskBudgetLedger {
  const policy = parseBudgetPolicy(options.policy);
  const roots = restoreRoots(options.initialRecords ?? []);
  let queue = Promise.resolve();

  function enqueue<T>(operation: () => Awaitable<T>): Promise<T> {
    const result = queue.then(operation);
    queue = result.then(() => undefined, () => undefined);
    return result;
  }

  function findCall(key: BudgetCallKey): BudgetCall | undefined {
    return roots.get(key.rootTaskId)?.calls.get(callId(key));
  }

  function settle(
    { key, usage, usd, apiUsd }: Parameters<BudgetLedger["settle"]>[0], unissued?: true,
  ): Promise<BudgetSettlement> {
    return enqueue(async () => {
      const call = findCall(key);
      if (!call || call.terminal || call.settlement) throw new Error(`调用没有待结算的预留：${key.callId}`);
      try {
        if (!isAmount(usd) || (apiUsd !== undefined && !isAmount(apiUsd))
          || ![usage.input, usage.output, usage.cacheRead, usage.cacheWrite].every(isTokenCount)) {
          throw new Error(`结算用量或费用无效：${key.callId}`);
        }
        const record: BudgetSettlement = {
          key: call.reservation.key,
          usage: { ...usage },
          usd: Math.max(usd, apiUsd ?? 0),
          ...(apiUsd !== undefined ? { apiUsd } : {}),
          ...(unissued ? { unissued } : {}),
          type: "budget-settlement",
          timestamp: Date.now(),
        };
        await options.persist?.(record);
        call.settlement = record;
        return record;
      } catch (error) {
        call.terminal = true;
        throw error;
      }
    });
  }

  return {
    policy,
    remainingRequests(rootTaskId) {
      const current = this.state(rootTaskId);
      return current.frozen ? 0 : Math.max(0, policy.maxRequests - current.requests);
    },
    reserve(input) {
      return enqueue(async () => {
        const root = getRoot(roots, input.key.rootTaskId);
        const { calls } = root;
        const { state: current, occupiedExact } = readStateWithExact([root], policy);
        if (current.overrun) throw new TaskBudgetLimitError("task_budget_overrun：实际费用或 token 超出预留");
        if (current.frozen) throw new TaskBudgetLimitError("task_budget_unsettled：预算账本已冻结，仍有预留或写入待确认");
        const id = callId(input.key);
        if (calls.has(id)) throw new TaskBudgetLimitError(`task_budget_duplicate：调用已预留 ${input.key.callId}`);
        if (current.requests >= policy.maxRequests) throw new TaskBudgetLimitError("task_budget_requests：请求额度已耗尽");
        if (!isTokenCount(input.inputTokens) || !isTokenCount(input.outputTokens) || input.outputTokens === 0
          || input.outputTokens > policy.maxOutputTokens) {
          throw new TaskBudgetLimitError("task_budget_tokens：输入或输出预留超出合同");
        }
        if (!isAmount(input.usd) || compareDecimal(addDecimal(occupiedExact, toDecimal(input.usd)), toDecimal(policy.maxUsd)) > 0) {
          throw new TaskBudgetLimitError("task_budget_usd：余额不足以预留本次请求");
        }
        const record: BudgetReservationRecord = {
          ...input, key: { ...input.key }, type: "budget-reservation", timestamp: Date.now(),
        };
        try {
          await options.persist?.(record);
        } catch (error) {
          // 写入失败时，无法确定预留是否已经进入会话日志。
          root.reservationWriteFailed = true;
          throw error;
        }
        calls.set(id, { reservation: record });
        return record;
      });
    },
    settle(input) {
      return settle(input);
    },
    async releaseUnissued(key) {
      await settle({ key, usd: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }, true);
    },
    markUnsettled(key, _reason) {
      return enqueue(() => {
        const call = findCall(key);
        if (!call) throw new Error(`调用没有对应的预算预留：${key.callId}`);
        if (!call.settlement) call.terminal = true;
      });
    },
    state(rootTaskId) {
      if (rootTaskId === undefined) return readState(roots.values(), policy);
      const root = roots.get(rootTaskId);
      return readState(root ? [root] : [], policy);
    },
  };
}

export function budgetLedgerPlugin(policy: BudgetPolicy, { useSession = false } = {}): Plugin {
  return {
    name: "budget-ledger",
    requires: useSession ? [SessionToken] : [],
    setup(ctx) {
      const session = useSession ? ctx.get(SessionToken) : undefined;
      ctx.provide(BudgetLedgerToken, createBudgetLedger({
        policy,
        initialRecords: session?.records(),
        persist: session && ((record) => session.appendBudget(record)),
      }));
    },
  };
}
