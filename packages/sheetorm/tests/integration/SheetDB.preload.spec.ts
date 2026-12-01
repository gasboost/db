import { InMemoryCacheService } from "@gasboost/fake-core";
import { NodeLockService, NodeUtilities } from "@gasboost/fake-node";
import { column, eq, exists, outerColumn, RowLevelSecurity } from "@gasboost/rls";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { InMemoryDataStore, InMemoryGateway, SheetDB, SheetTable } from "../../src";

function createContext(checkParentOnInsert = false) {
  const parents = new SheetTable({
    dbId: "db",
    name: "parents",
    primaryKey: "id",
    schema: z.object({ id: z.number(), name: z.string() }),
  });
  const children = new SheetTable({
    dbId: "db",
    name: "children",
    primaryKey: "id",
    schema: z.object({ id: z.number(), parentId: z.number() }),
  });
  const others = new SheetTable({
    dbId: "db",
    name: "others",
    primaryKey: "id",
    schema: z.object({ id: z.number(), detail: z.object({ date: z.date() }) }),
  });
  children.reference("parentId", parents, "id", "cascade");

  const store = new InMemoryDataStore(new Map([
    ["db:parents", [["id", "name"], [1, "first"]]],
    ["db:children", [["id", "parentId"], [10, 1]]],
    ["db:others", [["id", "detail"]]],
  ]));
  const gateway = new InMemoryGateway(store);
  const readMany = vi.spyOn(gateway, "readMany");
  const db = new SheetDB({
    tables: [parents, children, others] as const,
    gateway,
    cacheService: new InMemoryCacheService(),
    utilities: new NodeUtilities(),
    lockService: new NodeLockService({ scriptId: "sheetorm-preload-test", userId: "user-1" }),
    rowLevelSecurity: checkParentOnInsert ? [
      new RowLevelSecurity({
        table: children,
        insert: {
          check: exists(parents, eq(column(parents, "id"), outerColumn(children, "parentId"))),
        },
      }),
    ] : [],
  });
  return { db, gateway, readMany, store };
}

describe("SheetDB preload invalidation", () => {
  it("invalidates create, update and upsert targets while retaining unrelated and untouched child rows", () => {
    const { db, readMany } = createContext();
    db.preload(["parents", "children", "others"]);

    const parents = db.table("parents");
    parents.create([{ id: 2, name: "second" }]);
    readMany.mockClear();
    expect(db.findMany(["parents", "children", "others"])).toEqual({
      parents: [{ id: 1, name: "first" }, { id: 2, name: "second" }],
      children: [{ id: 10, parentId: 1 }],
      others: [],
    });
    expect(readMany).toHaveBeenCalledExactlyOnceWith([{ dbId: "db", sheetName: "parents" }]);

    db.preload(["parents"]);
    parents.update([{ id: 2, name: "updated" }]);
    expect(parents.find()[1].name).toBe("updated");

    db.preload(["parents"]);
    parents.upsert([{ id: 2, name: "upserted" }, { id: 3, name: "third" }]);
    readMany.mockClear();
    expect(parents.find().slice(1)).toEqual([
      { id: 2, name: "upserted" }, { id: 3, name: "third" },
    ]);
    parents.find();
    expect(readMany).toHaveBeenCalledTimes(2);
  });

  it("invalidates nested inserts and cascade deletes", () => {
    const { db, readMany } = createContext();
    db.preload(["parents", "children", "others"]);
    db.table("parents").create([{ id: 2, name: "second", relations: { children: [{ id: 20 }] } }]);
    expect(db.findMany(["children"]).children).toEqual([
      { id: 10, parentId: 1 }, { id: 20, parentId: 2 },
    ]);

    db.preload(["parents", "children"]);
    db.table("parents").delete([1, 2]);
    readMany.mockClear();
    expect(db.findMany(["parents", "children", "others"])).toEqual({
      parents: [], children: [], others: [],
    });
    expect(readMany).toHaveBeenCalledExactlyOnceWith([
      { dbId: "db", sheetName: "parents" },
      { dbId: "db", sheetName: "children" },
    ]);
  });

  it("invalidates both tables when a nested gateway insert throws after writing", () => {
    const { db, gateway, readMany } = createContext();
    db.preload(["parents", "children", "others"]);
    const insert = gateway.insert.bind(gateway);
    vi.spyOn(gateway, "insert").mockImplementation((records) => {
      insert(records);
      if (records[0]?.parentId !== undefined) throw new Error("insert failed");
    });

    expect(() => db.table("parents").create([
      { id: 2, name: "second", relations: { children: [{ id: 20 }] } },
    ])).toThrow("insert failed");
    readMany.mockClear();
    expect(db.findMany(["parents", "children", "others"])).toEqual({
      parents: [{ id: 1, name: "first" }, { id: 2, name: "second" }],
      children: [{ id: 10, parentId: 1 }, { id: 20, parentId: 2 }],
      others: [],
    });
    expect(readMany).toHaveBeenCalledExactlyOnceWith([
      { dbId: "db", sheetName: "parents" },
      { dbId: "db", sheetName: "children" },
    ]);
  });

  it("uses current storage inside transactions and invalidates only committed changes on success", () => {
    const { db, readMany, store } = createContext();
    db.preload(["parents", "children", "others"]);
    store.set("db:parents", [["id", "name"], [1, "external"]]);

    db.transaction(() => {
      expect(db.table("parents").find()).toEqual([{ id: 1, name: "external" }]);
      db.table("parents").update([{ id: 1, name: "committed" }]);
      db.preload(["parents"]);
      expect(db.findMany(["parents"]).parents).toEqual([{ id: 1, name: "external" }]);
    });

    readMany.mockClear();
    expect(db.findMany(["parents", "children", "others"]).parents).toEqual([
      { id: 1, name: "committed" },
    ]);
    expect(readMany).toHaveBeenCalledExactlyOnceWith([{ dbId: "db", sheetName: "parents" }]);
  });

  it("invalidates all rewritten tables on transaction rollback after a partial commit", () => {
    const { db, gateway, readMany, store } = createContext();
    db.preload(["parents", "children", "others"]);
    store.set("db:parents", [["id", "name"], [1, "external"]]);
    const remove = gateway.delete.bind(gateway);
    vi.spyOn(gateway, "delete").mockImplementationOnce((...args) => {
      remove(...args);
      throw new Error("delete failed");
    });

    expect(() => db.transaction(() => db.table("parents").delete([1]))).toThrow("delete failed");
    readMany.mockClear();
    expect(db.findMany(["parents", "children", "others"])).toEqual({
      parents: [{ id: 1, name: "external" }],
      children: [{ id: 10, parentId: 1 }],
      others: [],
    });
    expect(readMany).toHaveBeenCalledExactlyOnceWith([
      { dbId: "db", sheetName: "parents" },
      { dbId: "db", sheetName: "children" },
      { dbId: "db", sheetName: "others" },
    ]);
  });

  it("continues to use fresh records for constraints and write RLS", () => {
    const { db, store } = createContext(true);
    db.preload(["parents"]);
    store.set("db:parents", [["id", "name"], [2, "external"]]);

    expect(() => db.table("parents").create([{ id: 2, name: "duplicate" }])).toThrow(/primary key/i);
    expect(() => db.table("children").create([{ id: 11, parentId: 1 }])).toThrow("RLS denied insert");
    expect(db.table("children").create([{ id: 12, parentId: 2 }])).toEqual([{ id: 12, parentId: 2 }]);
  });

  it("protects nested values when structuredClone is unavailable", () => {
    const { db, gateway, readMany, store } = createContext();
    const date = new Date("2026-01-01T00:00:00Z");
    store.set("db:others", [["id", "detail"], [1, { date }]]);
    const raw = gateway.readMany([{ dbId: "db", sheetName: "others" }]);

    readMany.mockReturnValueOnce(raw);
    vi.stubGlobal("structuredClone", undefined);
    try {
      db.preload(["others"]);
      raw.get("db:others")![0].detail.date.setUTCFullYear(1990);
      db.findMany(["others"]).others[0].detail.date.setUTCFullYear(2000);
      expect(db.findMany(["others"]).others[0].detail.date).toEqual(date);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("invalidates seed, migrate and explicit rollback", () => {
    const { db, readMany, store } = createContext();
    const date = new Date("2026-01-01T00:00:00Z");
    db.preload(["others"]);
    db.seed("others", [{ id: 1, detail: { date } }]);
    expect(db.findMany(["others"]).others).toEqual([{ id: 1, detail: { date } }]);

    db.preload(["others"]);
    db.migrate();
    readMany.mockClear();
    db.findMany(["others"]);
    expect(readMany).toHaveBeenCalledTimes(1);

    const table = db.definition("others");
    db.commit(table);
    store.set("db:others", [["id", "detail"], [2, { date }]]);
    db.preload(["others"]);
    db.rollback(table);
    expect(db.findMany(["others"]).others).toEqual([{ id: 1, detail: { date } }]);
  });
});
