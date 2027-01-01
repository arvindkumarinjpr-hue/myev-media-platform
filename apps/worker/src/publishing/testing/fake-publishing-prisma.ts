import { randomUUID } from "crypto";

/**
 * A deliberately small in-memory stand-in for the handful of Prisma
 * delegates the publishing services touch — enough to unit-test their
 * state-machine guards (conditional `updateMany` + history row) without
 * Postgres. It implements only the `where` operators those services
 * actually use; an unsupported one throws rather than silently matching
 * everything, so a test can never pass on a guard the fake ignored.
 */
type Row = Record<string, unknown>;

function matchesValue(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== "object" || expected instanceof Date) {
    if (actual instanceof Date && expected instanceof Date) return actual.getTime() === expected.getTime();
    return actual === expected;
  }
  const filter = expected as Record<string, unknown>;
  for (const [op, operand] of Object.entries(filter)) {
    const a = actual instanceof Date ? actual.getTime() : (actual as number);
    const b = operand instanceof Date ? operand.getTime() : (operand as number);
    if (op === "in") {
      if (!(operand as unknown[]).includes(actual)) return false;
    } else if (op === "lt") {
      if (!(a < b)) return false;
    } else if (op === "lte") {
      if (!(a <= b)) return false;
    } else if (op === "gt") {
      if (!(a > b)) return false;
    } else if (op === "not") {
      if (actual === operand) return false;
    } else if (op === "path") {
      // Json path filter: { path: [key], equals: value }
      const key = (operand as string[])[0];
      if (((actual ?? {}) as Row)[key] !== filter.equals) return false;
    } else if (op === "equals") {
      if (!("path" in filter) && actual !== operand) return false;
    } else {
      throw new Error(`fake prisma: unsupported where operator "${op}"`);
    }
  }
  return true;
}

export class FakeTable {
  readonly rows: Row[] = [];
  /** Set to make the NEXT n write calls (create/updateMany) on this table reject — simulates a database blip. */
  failWrites = 0;
  /** Set to make the NEXT n read calls (findFirst/findUnique/findMany) reject. */
  failReads = 0;

  constructor(
    private readonly relations: Record<string, (row: Row, where: Row) => boolean> = {},
    private readonly touchUpdatedAt = false,
  ) {}

  private matches(row: Row, where: Row = {}): boolean {
    return Object.entries(where).every(([key, expected]) => {
      if (expected === undefined) return true;
      if (this.relations[key]) return this.relations[key](row, expected as Row);
      return matchesValue(row[key], expected);
    });
  }

  private read(): void {
    if (this.failReads > 0) {
      this.failReads -= 1;
      throw new Error("fake prisma: simulated read failure");
    }
  }

  private write(): void {
    if (this.failWrites > 0) {
      this.failWrites -= 1;
      throw new Error("fake prisma: simulated write failure");
    }
  }

  insert(data: Row): Row {
    const row: Row = { id: randomUUID(), ...data };
    this.rows.push(row);
    return row;
  }

  async create(args: { data: Row }): Promise<Row> {
    this.write();
    return this.insert({ occurredAt: new Date(), createdAt: new Date(), ...args.data });
  }

  async findFirst(args: { where?: Row; orderBy?: Record<string, "asc" | "desc"> } = {}): Promise<Row | null> {
    this.read();
    const found = this.rows.map((row, index) => ({ row, index })).filter(({ row }) => this.matches(row, args.where));
    if (args.orderBy) {
      const [[key, direction]] = Object.entries(args.orderBy);
      const sign = direction === "asc" ? 1 : -1;
      // Insertion order breaks timestamp ties, so "desc" returns the most recently written of two rows created in the same millisecond.
      found.sort((x, y) => sign * ((x.row[key] as Date).getTime() - (y.row[key] as Date).getTime() || x.index - y.index));
    }
    return found[0]?.row ?? null;
  }

  async findUnique(args: { where: Row }): Promise<Row | null> {
    return this.findFirst(args);
  }

  async findMany(args: { where?: Row; take?: number } = {}): Promise<Row[]> {
    this.read();
    const found = this.rows.filter((row) => this.matches(row, args.where));
    return args.take ? found.slice(0, args.take) : found;
  }

  async count(args: { where?: Row } = {}): Promise<number> {
    return this.rows.filter((row) => this.matches(row, args.where)).length;
  }

  async updateMany(args: { where?: Row; data: Row }): Promise<{ count: number }> {
    this.write();
    const found = this.rows.filter((row) => this.matches(row, args.where));
    for (const row of found) {
      for (const [key, value] of Object.entries(args.data)) {
        if (value === undefined) continue;
        if (value !== null && typeof value === "object" && !(value instanceof Date) && "increment" in (value as Row)) {
          row[key] = (row[key] as number) + ((value as Row).increment as number);
        } else {
          row[key] = value;
        }
      }
      if (this.touchUpdatedAt && !("updatedAt" in args.data)) row.updatedAt = new Date();
    }
    return { count: found.length };
  }
}

export class FakePublishingPrisma {
  readonly workspace = new FakeTable();
  readonly publishAttempt = new FakeTable();
  readonly backgroundJob = new FakeTable();
  readonly backgroundJobHistory = new FakeTable();
  readonly scheduledJob = new FakeTable();
  readonly contentItem = new FakeTable();
  readonly publishingChannelAccount = new FakeTable();
  readonly publication = new FakeTable();
  readonly publicationTarget = new FakeTable(
    {
      // `attempts: { none: { occurredAt: { gt } } }`
      attempts: (row, where) => {
        const none = where.none as Row;
        return !this.publishAttempt.rows.some((attempt) => attempt.publicationTargetId === row.id && matchesValue(attempt.occurredAt, none.occurredAt));
      },
      // `publication: { scheduledFor: { lt } }`
      publication: (row, where) => {
        const publication = this.publication.rows.find((candidate) => candidate.id === row.publicationId);
        return !!publication && matchesValue(publication.scheduledFor, where.scheduledFor);
      },
    },
    true,
  );

  private tables(): FakeTable[] {
    return Object.values(this).filter((value): value is FakeTable => value instanceof FakeTable);
  }

  /** Interactive transactions only. A thrown error rolls every table back to its pre-transaction contents (row objects are restored in place, so references held by a test stay valid). */
  async $transaction<T>(fn: (tx: this) => Promise<T>): Promise<T> {
    const snapshot = this.tables().map((table) => ({ table, rows: table.rows.map((row) => ({ row, copy: { ...row } })) }));
    try {
      return await fn(this);
    } catch (err) {
      for (const { table, rows } of snapshot) {
        table.rows.length = 0;
        for (const { row, copy } of rows) {
          for (const key of Object.keys(row)) delete row[key];
          Object.assign(row, copy);
          table.rows.push(row);
        }
      }
      throw err;
    }
  }

  seedWorkspace(): { id: string; publicId: string } {
    return this.workspace.insert({ publicId: randomUUID() }) as { id: string; publicId: string };
  }

  seedTarget(workspaceId: string, overrides: Row = {}): Row & { id: string; publicId: string } {
    const contentItem = this.contentItem.insert({ workspaceId, publicId: randomUUID(), contentType: "SOCIAL_POST", currentVersionId: null });
    const channelAccount = this.publishingChannelAccount.insert({ workspaceId, publicId: randomUUID() });
    const publication = this.publication.insert({ workspaceId, scheduledFor: null });
    return this.publicationTarget.insert({
      publicId: randomUUID(),
      workspaceId,
      // Pre-joined for `select: { workspace: { select: { publicId } } }`.
      workspace: { publicId: this.workspace.rows.find((row) => row.id === workspaceId)?.publicId },
      publicationId: publication.id,
      contentItemId: contentItem.id,
      channelAccountId: channelAccount.id,
      status: "QUEUED",
      retryCount: 0,
      lastErrorCode: null,
      lastErrorMessageSafe: null,
      externalContentId: null,
      updatedAt: new Date(),
      ...overrides,
    }) as Row & { id: string; publicId: string };
  }
}
