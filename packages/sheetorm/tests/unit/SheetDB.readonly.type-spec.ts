import { defineTable } from "@gasboost/table";
import { z } from "zod";
import { SheetDB, SheetTable, type SheetDBConfig, type SheetTableConfig } from "../../src";

const schema = z.object({ id: z.number(), parentId: z.number() });
const owned = new SheetTable({ dbId: "local", name: "owned", primaryKey: "id", schema });
const explicit = new SheetTable({ dbId: "local", name: "explicit", primaryKey: "id", schema, readonly: false });
const definition = defineTable({ name: "remote", primaryKey: "id", schema });
const imported = new SheetTable({ ...definition, dbId: "remote", readonly: true });
const tables = [owned, explicit, imported] as const;

function checkTypes(
  config: Omit<SheetDBConfig<typeof tables>, "tables">,
  dynamic: boolean,
) {
  const db = new SheetDB({ ...config, tables });
  const readonlyMode: true = db.definition("remote").readonly;
  const id: number = db.table("remote").find()[0].id;
  const joinedId: number = db.find(db.query("owned").join("parentId", "remote", "id"))[0].relations.remote[0].id;
  void [readonlyMode, id, joinedId];
  db.preload(["remote"]);
  db.transaction(() => db.table("remote").find());
  owned.reference("parentId", imported, "id", "cascade");
  imported.reference("parentId", owned, "id", "restrict");
  db.table("owned").create([{ id: 1, parentId: 1, relations: { explicit: [{ id: 2 }] } }]);
  db.table("explicit").update([{ id: 1, parentId: 1 }]);
  db.table("owned").upsert([{ id: 1, parentId: 1 }]);
  db.table("explicit").delete([1]);
  db.seed("owned", [{ id: 1, parentId: 1 }]);
  db.commit(owned);
  db.rollback(explicit);

  const selected = db.table("remote");
  // @ts-expect-error readonly blocks create, including empty batches
  selected.create([]);
  // @ts-expect-error readonly blocks update
  selected.update([]);
  // @ts-expect-error readonly blocks upsert
  selected.upsert([]);
  // @ts-expect-error readonly blocks delete
  selected.delete([]);
  // @ts-expect-error readonly tables cannot be seeded
  db.seed("remote", [{ id: 1, parentId: 1 }]);
  // @ts-expect-error readonly tables cannot be committed directly
  db.commit(imported);
  // @ts-expect-error readonly tables cannot be rolled back directly
  db.rollback(imported);
  // @ts-expect-error readonly settings cannot be reassigned
  imported.readonly = false;
  // @ts-expect-error readonly children only support Restrict
  imported.reference("parentId", owned, "id", "cascade");
  // @ts-expect-error readonly children only support Restrict
  imported.reference("parentId", owned, "id", "set null");
  // @ts-expect-error readonly children cannot be created through relation payloads
  db.table("owned").create([{ id: 1, relations: { explicit: [{ relations: { remote: [] } }] } }]);
  // @ts-expect-error writable tables retain their schema field types
  db.table("owned").update([{ id: "wrong", parentId: 1 }]);

  const cache = config.cacheService.getScriptCache();
  // @ts-expect-error readonly tables cannot be locked
  imported.lock(cache, config.utilities, config.lockService);
  // @ts-expect-error readonly tables cannot borrow a lock
  imported.holdLock(cache, config.utilities, config.lockService);

  const dynamicConfig: SheetTableConfig<"remote", typeof schema> = {
    ...definition, dbId: "remote", readonly: dynamic,
  };
  const dynamicTable: SheetTable<"remote", typeof schema> = new SheetTable(dynamicConfig);
  const dynamicDb = new SheetDB({
    tables: [dynamicTable] as const,
    gateway: config.gateway,
    cacheService: config.cacheService,
    utilities: config.utilities,
    lockService: config.lockService,
  });
  dynamicDb.table("remote").create([]);
}

void checkTypes;
