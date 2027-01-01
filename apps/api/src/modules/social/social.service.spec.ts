import { inChunks } from "./social.service";

describe("inChunks (bind-parameter ceiling guard for the social list)", () => {
  it("runs no query for an empty id list", async () => {
    const query = jest.fn(async (ids: string[]) => ids);
    expect(await inChunks([], query)).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it("issues a single query when the ids fit in one chunk", async () => {
    const query = jest.fn(async (ids: string[]) => ids.map((id) => ({ id })));
    expect(await inChunks(["a", "b"], query, 5)).toEqual([{ id: "a" }, { id: "b" }]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("splits a large id list into bounded chunks and concatenates every row in order", async () => {
    const ids = Array.from({ length: 40_000 }, (_, i) => `id-${i}`);
    const query = jest.fn(async (chunk: string[]) => chunk.map((id) => ({ id })));
    const rows = await inChunks(ids, query);
    expect(query).toHaveBeenCalledTimes(8);
    for (const [chunk] of query.mock.calls) expect(chunk.length).toBeLessThanOrEqual(5000);
    expect(rows.map((r) => r.id)).toEqual(ids);
  });

  it("handles an exact multiple of the chunk size without an empty trailing query", async () => {
    const query = jest.fn(async (chunk: string[]) => chunk);
    await inChunks(["a", "b", "c", "d"], query, 2);
    expect(query.mock.calls.map(([chunk]) => chunk)).toEqual([["a", "b"], ["c", "d"]]);
  });
});
