import { InMemoryCacheService } from "@gasboost/fake-core";
import { NodeLockService, NodeUtilities } from "@gasboost/fake-node";
import {
  allow,
  column,
  eq,
  exists,
  outerColumn,
  principal,
  RowLevelSecurity,
} from "@gasboost/rls";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { SheetDB, SheetGateway, SheetTable } from "../../src";

function createContext(otherDbId = "db") {
  const stores = new SheetTable({
    dbId: "db",
    name: "stores",
    primaryKey: "id",
    schema: z.object({ id: z.number(), ownerId: z.string() }),
  });
  const products = new SheetTable({
    dbId: otherDbId,
    name: "products",
    primaryKey: "id",
    schema: z.object({ id: z.number(), storeId: z.number() }),
  });
  const orders = new SheetTable({
    dbId: "db",
    name: "orders",
    primaryKey: "id",
    schema: z.object({ id: z.number(), productId: z.number() }),
  });
  const secrets = new SheetTable({
    dbId: "db",
    name: "secrets",
    primaryKey: "id",
    schema: z.object({ id: z.number() }),
  });
  const empty = new SheetTable({
    dbId: "db",
    name: "empty",
    primaryKey: "id",
    schema: z.object({ id: z.number() }),
  });
  const values = new Map<string, unknown[][]>([
    [
      "stores",
      [
        ["id", "ownerId"],
        [1, "u1"],
        [2, "u2"],
      ],
    ],
    [
      "products",
      [
        ["id", "storeId"],
        [10, 1],
        [20, 2],
      ],
    ],
    [
      "orders",
      [
        ["id", "productId"],
        [100, 10],
        [200, 20],
      ],
    ],
    ["secrets", [["id"], [999]]],
    ["empty", []],
  ]);
  const batchGet = vi.fn((_dbId: string, options: { ranges: string[] }) => ({
    valueRanges: options.ranges.map((range) => ({
      values: values.get(range.slice(1, range.indexOf("'!"))),
    })),
  }));
  const gateway = new SheetGateway({
    Spreadsheets: { Values: { batchGet } },
  } as unknown as GoogleAppsScript.Sheets);
  const db = new SheetDB({
    tables: [stores, products, orders, secrets, empty] as const,
    gateway,
    cacheService: new InMemoryCacheService(),
    utilities: new NodeUtilities(),
    lockService: new NodeLockService({ scriptId: "sheetorm-test", userId: "user-1" }),
    principal: { userId: "u1" },
    rowLevelSecurity: [
      new RowLevelSecurity({
        table: stores,
        select: {
          using: eq(
            column(stores, "ownerId"),
            principal(z.object({ userId: z.string() }), "userId"),
          ),
        },
      }),
      new RowLevelSecurity({
        table: products,
        select: {
          using: exists(
            stores,
            eq(column(stores, "id"), outerColumn(products, "storeId")),
          ),
        },
      }),
      new RowLevelSecurity({
        table: orders,
        select: {
          using: exists(
            products,
            eq(column(products, "id"), outerColumn(orders, "productId")),
          ),
        },
      }),
      new RowLevelSecurity({ table: secrets, insert: { check: allow() } }),
    ],
  });
  return { db, batchGet, values };
}

describe("SheetDB.findMany", () => {
  it("batches tables and applies each select policy, including default deny", () => {
    const { db, batchGet } = createContext();
    expect(
      db.findMany(["stores", "products", "orders", "secrets", "empty"]),
    ).toEqual({
      stores: [{ id: 1, ownerId: "u1" }],
      products: [{ id: 10, storeId: 1 }],
      orders: [{ id: 100, productId: 10 }],
      secrets: [],
      empty: [],
    });
    expect(batchGet).toHaveBeenCalledExactlyOnceWith("db", {
      ranges: [
        "'stores'!A:ZZZ",
        "'products'!A:ZZZ",
        "'orders'!A:ZZZ",
        "'secrets'!A:ZZZ",
        "'empty'!A:ZZZ",
      ],
      valueRenderOption: "UNFORMATTED_VALUE",
    });
  });

  it("loads transitive RLS dependencies but only returns requested tables", () => {
    const { db, batchGet } = createContext();
    expect(db.findMany(["orders"])).toEqual({
      orders: [{ id: 100, productId: 10 }],
    });
    expect(batchGet).toHaveBeenCalledExactlyOnceWith("db", {
      ranges: ["'orders'!A:ZZZ", "'products'!A:ZZZ", "'stores'!A:ZZZ"],
      valueRenderOption: "UNFORMATTED_VALUE",
    });
  });

  it("groups requested and dependency tables by spreadsheet", () => {
    const { db, batchGet } = createContext("catalog");
    expect(db.findMany(["orders", "products"])).toEqual({
      orders: [{ id: 100, productId: 10 }],
      products: [{ id: 10, storeId: 1 }],
    });
    expect(batchGet).toHaveBeenCalledTimes(2);
    expect(batchGet).toHaveBeenCalledWith("db", {
      ranges: ["'orders'!A:ZZZ", "'stores'!A:ZZZ"],
      valueRenderOption: "UNFORMATTED_VALUE",
    });
    expect(batchGet).toHaveBeenCalledWith("catalog", {
      ranges: ["'products'!A:ZZZ"],
      valueRenderOption: "UNFORMATTED_VALUE",
    });
  });

  it("returns all rows when a table has no RLS policy", () => {
    const { db, values } = createContext();
    values.set("empty", [["id"], [1], [2]]);
    expect(db.findMany(["empty"])).toEqual({ empty: [{ id: 1 }, { id: 2 }] });
  });

  it("returns an empty object without Sheets calls for empty input", () => {
    const { db, batchGet } = createContext();
    expect(db.findMany([])).toEqual({});
    expect(batchGet).not.toHaveBeenCalled();
  });

  it("deduplicates requested tables and dependency reads", () => {
    const { db, batchGet } = createContext();
    expect(db.findMany(["products", "stores", "products"])).toEqual({
      products: [{ id: 10, storeId: 1 }],
      stores: [{ id: 1, ownerId: "u1" }],
    });
    expect(batchGet).toHaveBeenCalledExactlyOnceWith("db", {
      ranges: ["'products'!A:ZZZ", "'stores'!A:ZZZ"],
      valueRenderOption: "UNFORMATTED_VALUE",
    });
  });

  it("rejects unknown tables before reading from Sheets", () => {
    const { db, batchGet } = createContext();
    // @ts-expect-error unregistered table
    expect(() => db.findMany(["unknown"])).toThrow(
      "Table 'unknown' not found.",
    );
    expect(batchGet).not.toHaveBeenCalled();
  });

  it("preserves the selected table and does not cache results across calls", () => {
    const { db, values } = createContext();
    db.table("stores");
    db.findMany(["orders"]);
    expect(db.find()).toEqual([{ id: 1, ownerId: "u1" }]);
    values.set("orders", [
      ["id", "productId"],
      [300, 10],
    ]);
    expect(db.findMany(["orders"])).toEqual({
      orders: [{ id: 300, productId: 10 }],
    });
  });
});

describe("SheetDB.preload", () => {
  it("batches same-spreadsheet tables and reuses raw rows across finds, JOINs and principal changes", () => {
    const { db, batchGet } = createContext();
    const selected = db.table("stores");
    const names = ["orders", "products", "stores", "empty", "stores"] as const;
    db.preload(names);

    expect(batchGet).toHaveBeenCalledExactlyOnceWith("db", {
      ranges: ["'orders'!A:ZZZ", "'products'!A:ZZZ", "'stores'!A:ZZZ", "'empty'!A:ZZZ"],
      valueRenderOption: "UNFORMATTED_VALUE",
    });
    const stores = selected.find();
    expect(stores).toEqual([{ id: 1, ownerId: "u1" }]);
    stores[0].ownerId = "u2";
    stores.pop();

    const query = db.query("products").join("storeId", "stores", "id");
    const joined = db.find(query);
    expect(joined).toEqual([
      { id: 10, storeId: 1, relations: { stores: [{ id: 1, ownerId: "u1" }] } },
    ]);
    joined[0].relations.stores[0].id = 999;
    expect(db.findMany(["orders", "stores", "empty"])).toEqual({
      orders: [{ id: 100, productId: 10 }],
      stores: [{ id: 1, ownerId: "u1" }],
      empty: [],
    });

    db.setPrincipal({ userId: "u2" });
    expect(db.find(query)).toEqual([
      { id: 20, storeId: 2, relations: { stores: [{ id: 2, ownerId: "u2" }] } },
    ]);
    expect(batchGet).toHaveBeenCalledTimes(1);
  });

  it("groups spreadsheets and refreshes only the requested tables", () => {
    const { db, batchGet, values } = createContext("catalog");
    const selected = db.table("stores");

    db.preload([]);
    // @ts-expect-error unregistered table
    expect(() => db.preload(["stores", "unknown"])).toThrow("Table 'unknown' not found.");
    expect(batchGet).not.toHaveBeenCalled();

    db.preload(["stores", "products", "empty"]);
    expect(batchGet.mock.calls.map(([id, { ranges }]) => [id, ranges])).toEqual([
      ["db", ["'stores'!A:ZZZ", "'empty'!A:ZZZ"]],
      ["catalog", ["'products'!A:ZZZ"]],
    ]);
    batchGet.mockClear();

    values.set("orders", [["id", "productId"], [300, 10]]);
    expect(db.find(db.query("orders"))).toEqual([{ id: 300, productId: 10 }]);
    values.set("orders", [["id", "productId"], [400, 10]]);
    expect(db.findMany(["orders"])).toEqual({ orders: [{ id: 400, productId: 10 }] });
    expect(batchGet.mock.calls.map(([id, { ranges }]) => [id, ranges])).toEqual([
      ["db", ["'orders'!A:ZZZ"]],
      ["db", ["'orders'!A:ZZZ"]],
    ]);

    db.preload(["orders"]);
    values.set("stores", [["id", "ownerId"], [1, "u1"], [3, "u1"]]);
    values.set("products", [["id", "storeId"], [30, 3]]);
    values.set("orders", [["id", "productId"], [500, 30]]);
    db.preload(["stores"]);
    batchGet.mockClear();
    expect(db.findMany(["stores", "products", "orders"])).toEqual({
      stores: [{ id: 1, ownerId: "u1" }, { id: 3, ownerId: "u1" }],
      products: [{ id: 10, storeId: 1 }],
      orders: [{ id: 400, productId: 10 }],
    });
    db.clearPreload();
    expect(batchGet).not.toHaveBeenCalled();
    expect(selected.find()).toHaveLength(2);
    expect(db.findMany(["orders"])).toEqual({ orders: [{ id: 500, productId: 30 }] });
    expect(batchGet).toHaveBeenCalledTimes(3);
  });
});
