import { DOMAIN_JOB_NEVER_ENQUEUED_ERROR_CODE, DOMAIN_JOB_UNLINKED_AFTER_MS, DomainJobOrphanSweeper } from "./domain-job-orphan.sweeper";

/**
 * Audit remediation — the "never enqueued" half of the sweep: a domain
 * job row left QUEUED with no BackgroundJob linked (the API crashed, or
 * its enqueue failed, between creating the row and linking the job).
 */
type Row = { id: string; publicId: string; status: string; backgroundJobId: string | null; createdAt: Date; errorCode?: string };

function table(rows: Row[]) {
  return {
    rows,
    findMany: jest.fn(async ({ where }: { where: { backgroundJob?: unknown; backgroundJobId?: null; createdAt?: { lt: Date } } }) => {
      if (where.backgroundJob) return []; // the dead-BackgroundJob half is not under test here
      return rows.filter((row) => row.status === "QUEUED" && row.backgroundJobId === null && row.createdAt < where.createdAt!.lt);
    }),
    updateMany: jest.fn(async ({ where, data }: { where: { id: string; status: unknown; backgroundJobId?: null }; data: Partial<Row> }) => {
      const row = rows.find((candidate) => candidate.id === where.id);
      if (!row || row.status !== where.status || row.backgroundJobId !== null) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    }),
  };
}

const old = () => new Date(Date.now() - DOMAIN_JOB_UNLINKED_AFTER_MS - 60_000);
const row = (overrides: Partial<Row>): Row => ({ id: Math.random().toString(36), publicId: "pub", status: "QUEUED", backgroundJobId: null, createdAt: old(), ...overrides });

describe("DomainJobOrphanSweeper — never-enqueued rows (audit remediation)", () => {
  it("fails QUEUED rows with no BackgroundJob once they are past the threshold, on all three job tables", async () => {
    const aiJob = table([row({})]);
    const mediaJob = table([row({})]);
    const videoRenderJob = table([row({})]);
    const sweeper = new DomainJobOrphanSweeper({ aiJob, mediaJob, videoRenderJob } as never, { warn: jest.fn(), error: jest.fn() } as never);

    expect(await sweeper.sweep()).toBe(3);

    for (const t of [aiJob, mediaJob, videoRenderJob]) {
      expect(t.rows[0]).toMatchObject({ status: "FAILED", errorCode: DOMAIN_JOB_NEVER_ENQUEUED_ERROR_CODE });
    }
  });

  it("leaves alone: a recent row (submit still in flight), a linked row, and a row that is not QUEUED", async () => {
    const recent = row({ createdAt: new Date() });
    const linked = row({ backgroundJobId: "bg-1" });
    const running = row({ status: "RUNNING" });
    const aiJob = table([recent, linked, running]);
    const sweeper = new DomainJobOrphanSweeper({ aiJob, mediaJob: table([]), videoRenderJob: table([]) } as never, { warn: jest.fn(), error: jest.fn() } as never);

    expect(await sweeper.sweep()).toBe(0);
    expect([recent.status, linked.status, running.status]).toEqual(["QUEUED", "QUEUED", "RUNNING"]);
  });

  it("does not fail a row that gets linked between the scan and the write (guarded update)", async () => {
    const racing = row({});
    const aiJob = table([racing]);
    aiJob.findMany.mockImplementation(async ({ where }: { where: { backgroundJob?: unknown } }) => {
      if (where.backgroundJob) return [];
      const found = [{ ...racing }];
      racing.backgroundJobId = "bg-late"; // the API's link lands now
      return found as never;
    });
    const sweeper = new DomainJobOrphanSweeper({ aiJob, mediaJob: table([]), videoRenderJob: table([]) } as never, { warn: jest.fn(), error: jest.fn() } as never);

    expect(await sweeper.sweep()).toBe(0);
    expect(racing.status).toBe("QUEUED");
  });
});
