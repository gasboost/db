import { InMemoryCacheService } from "@gasboost/fake-core";
import { NodeLockService, NodeUtilities } from "@gasboost/fake-node";
import { allow, column, eq, exists, outerColumn, RowLevelSecurity } from "@gasboost/rls";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { InMemoryDataStore, InMemoryGateway, SheetDB, SheetTable } from "../../src";

function setup(readonly: boolean = true, checkRemoteForUpdate = false) {
  const parents = new SheetTable({
    dbId: "local", name: "parents", primaryKey: "id", schema: z.object({ id: z.number() }),
  });
  const children = new SheetTable({
    dbId: "local", name: "children", primaryKey: "id", readonly: false,
    schema: z.object({ id: z.number(), parentId: z.number() }),
  }).reference("parentId", parents, "id", "cascade");
  const remote = new SheetTable({
    dbId: "remote", name: "remoteChildren", primaryKey: "id", readonly,
    schema: z.object({ id: z.number(), childId: z.number() }),
  }).reference("childId", children, "id", "restrict");
  const store = new InMemoryDataStore(new Map([
    ["local:parents", [["id"], [1], [2]]],
    ["local:children", [["id", "parentId"], [10, 1], [20, 2]]],
    ["remote:remoteChildren", [["id", "childId"], [100, 10]]],
  ]));
  const gateway = new InMemoryGateway(store);
  const cacheService = new InMemoryCacheService();
  const utilities = new NodeUtilities();
  const lockService = new NodeLockService({ scriptId: "sheetorm-readonly", userId: "user-1" });
  const afterCommit = vi.fn();
  const db = new SheetDB({
    tables: [parents, children, remote] as const,
    gateway, cacheService, utilities, lockService, afterCommit,
    rowLevelSecurity: checkRemoteForUpdate ? [new RowLevelSecurity({
      table: children,
      update: {
        using: allow(),
        check: exists(remote, eq(column(remote, "childId"), outerColumn(children, "id"))),
      },
    })] : [],
  });
  return { db, parents, children, remote, store, gateway, cacheService, utilities, lockService, afterCommit };
}

describe("readonly SheetTable", () => {
  it("rejects direct writes and locks before touching the gateway, lock service or command cache", () => {
    const { db, remote, gateway, cacheService, utilities, lockService } = setup();
    const select = vi.spyOn(gateway, "table");
    const read = vi.spyOn(gateway, "read");
    const readMany = vi.spyOn(gateway, "readMany");
    const insert = vi.spyOn(gateway, "insert");
    const lock = vi.spyOn(lockService, "getScriptLock");
    const enqueue = vi.spyOn(remote.cache, "add");
    const cache = cacheService.getScriptCache();

    expect(() => Object.assign(remote, { readonly: false })).toThrow(TypeError);
    expect(() => Object.defineProperty(remote, "readonly", { value: false })).toThrow(TypeError);
    expect(remote.readonly).toBe(true);
    for (const write of [
      () => db.table("remoteChildren").create([]),
      () => db.table("remoteChildren").update([]),
      () => db.table("remoteChildren").upsert([]),
      () => db.table("remoteChildren").delete([]),
      () => db.seed("remoteChildren", []),
      () => db.commit(remote),
      () => db.rollback(remote),
      () => remote.lock(cache, utilities, lockService),
      () => remote.holdLock(cache, utilities, lockService),
    ]) {
      expect(write).toThrow("Table 'remoteChildren' is readonly.");
    }
    expect(select).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(readMany).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("preloads and joins across Spreadsheet IDs through the existing read APIs", () => {
    const { db, gateway, lockService, afterCommit } = setup();
    const readMany = vi.spyOn(gateway, "readMany");
    const lock = vi.spyOn(lockService, "getScriptLock");
    db.preload(["remoteChildren"]);

    expect(db.table("remoteChildren").find()).toEqual([{ id: 100, childId: 10 }]);
    const rows = db.find(db.query("children").join("id", "remoteChildren", "childId"));
    expect(rows[0].relations.remoteChildren).toEqual([{ id: 100, childId: 10 }]);
    expect(readMany.mock.calls).toEqual([
      [[{ dbId: "remote", sheetName: "remoteChildren" }]],
      [[{ dbId: "local", sheetName: "children" }]],
    ]);
    expect(lock).not.toHaveBeenCalled();
    expect(afterCommit).not.toHaveBeenCalled();
  });

  it.each([false, true])("excludes readonly from transaction writes (failure=%s)", (failure) => {
    const { db, remote, store, gateway, afterCommit } = setup();
    const select = vi.spyOn(gateway, "table");
    const lock = vi.spyOn(remote, "holdLock");
    const backup = vi.spyOn(remote.cache, "setExsist");
    const enqueue = vi.spyOn(remote.cache, "add");
    const clear = vi.spyOn(remote.cache, "clear");
    const write = vi.spyOn(store, "set");
    const run = () => db.transaction(() => {
      expect(db.table("remoteChildren").find()).toEqual([{ id: 100, childId: 10 }]);
      expect(() => db.table("remoteChildren").create([])).toThrow(/readonly/);
      db.table("parents").create([{ id: 3 }]);
      if (failure) {
        db.table("parents").create([{ id: 3 }]);
        // Simulate the owner changing its Spreadsheet after this transaction read it.
        store.set("remote:remoteChildren", [["id", "childId"], [101, 10]]);
      }
    });

    if (failure) {
      expect(run).toThrow(/Primary key constraint/);
      expect(afterCommit).not.toHaveBeenCalled();
    } else {
      run();
      expect(afterCommit).toHaveBeenCalledExactlyOnceWith([
        { table: "parents", before: null, after: { id: 3 } },
      ]);
    }
    expect(store.get("remote:remoteChildren").rows).toEqual([[failure ? 101 : 100, 10]]);
    expect(store.get("local:parents").rows).toEqual(failure ? [[1], [2]] : [[1], [2], [3]]);
    expect(write.mock.calls.filter(([key]) => key === "remote:remoteChildren")).toHaveLength(failure ? 1 : 0);
    expect(select).not.toHaveBeenCalledWith("remoteChildren", "remote");
    expect(lock).not.toHaveBeenCalled();
    expect(backup).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
  });

  it("checks readonly foreign keys on create, update and upsert without locking the owner table", () => {
    const { db, children, remote } = setup();
    children.reference("parentId", remote, "id", "cascade");
    const lock = vi.spyOn(remote, "holdLock");
    const table = db.table("children");
    expect(table.create([{ id: 30, parentId: 100 }])).toEqual([{ id: 30, parentId: 100 }]);
    expect(() => table.create([{ id: 40, parentId: 999 }])).toThrow(/Foreign key constraint/);
    expect(() => table.update([{ id: 30, parentId: 999 }])).toThrow(/Foreign key constraint/);
    expect(() => db.transaction(() => table.upsert([{ id: 40, parentId: 999 }]))).toThrow(/Foreign key constraint/);
    expect(table.find()).toContainEqual({ id: 30, parentId: 100 });
    expect(lock).not.toHaveBeenCalled();
  });

  it("keeps the update on its owned sheet when RLS reads a readonly sheet", () => {
    const { db, store, afterCommit } = setup(true, true);
    db.table("children").update([{ id: 10, parentId: 2 }]);
    expect(store.get("remote:remoteChildren").rows).toEqual([[100, 10]]);
    expect(store.get("local:children").rows).toEqual([[10, 2], [20, 2]]);
    expect(afterCommit).toHaveBeenCalledExactlyOnceWith([
      { table: "children", before: { id: 10, parentId: 1 }, after: { id: 10, parentId: 2 } },
    ]);
  });

  it("enforces Restrict through a cascade and refuses nested writes before queuing them", () => {
    const { db, parents, children, remote, gateway, store, afterCommit } = setup();
    const lock = vi.spyOn(remote, "holdLock");
    const backup = vi.spyOn(remote.cache, "setExsist");
    expect(() => remote.reference("childId", children, "id", "cascade")).toThrow(/readonly/);
    expect(() => remote.reference("childId", children, "id", "set null")).toThrow(/readonly/);
    expect(() => db.transaction(() => db.table("parents").delete([1]))).toThrow(
      "Delete restricted by relation 'remoteChildren.childId'.",
    );
    expect(afterCommit).not.toHaveBeenCalled();
    expect(store.get("local:children").rows).toEqual([[10, 1], [20, 2]]);
    expect(db.table("parents").delete([2])).toBe(true);
    expect(store.get("local:children").rows).toEqual([[10, 1]]);

    const read = vi.spyOn(gateway, "read");
    const rootLock = vi.spyOn(parents, "holdLock");
    const enqueue = vi.spyOn(parents.cache, "add");
    expect(() => db.table("parents").create([{
      id: 3, relations: { children: [{ id: 30, relations: { remoteChildren: [{ id: 300 }] } }] },
    }])).toThrow(/readonly/);
    expect(() => db.table("parents").upsert([{
      id: 3, relations: { remoteChildren: [{ id: 300 }] },
    } as { id: number }])).toThrow(/readonly/);
    expect(read).not.toHaveBeenCalled();
    expect(rootLock).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
    expect(backup).not.toHaveBeenCalled();
    expect(store.get("remote:remoteChildren").rows).toEqual([[100, 10]]);
  });

  it("migrates and protects only owned tables and retains explicit false writes", () => {
    const { db, gateway, remote, store } = setup();
    const setColumns = vi.spyOn(gateway, "setColumns");
    const select = vi.spyOn(gateway, "table");
    const lock = vi.spyOn(remote, "lock");
    const protect = vi.spyOn(gateway, "protect");
    db.migrate();
    db.protect();
    expect(setColumns.mock.calls).toEqual([
      ["local", "parents", ["id"]], ["local", "children", ["id", "parentId"]],
    ]);
    expect(protect).toHaveBeenCalledTimes(2);
    expect(select).not.toHaveBeenCalledWith("remoteChildren", "remote");
    expect(lock).not.toHaveBeenCalled();
    store.set("local:children", [["id", "parentId"]]);
    db.seed("children", [{ id: 30, parentId: 1 }]);
    expect(db.table("children").find()).toEqual([{ id: 30, parentId: 1 }]);

    const writable = setup(false);
    writable.db.table("remoteChildren").create([{ id: 101, childId: 20 }]);
    expect(writable.store.get("remote:remoteChildren").rows).toEqual([[100, 10], [101, 20]]);
  });
});
