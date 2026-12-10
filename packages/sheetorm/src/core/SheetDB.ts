import type {
  KeyedTableDefinition,
  TableChange,
  TableDefinition,
} from "@gasboost/table";
import {
  Query,
  QueryEvaluation,
  type QueryJoins,
  type QueryResult,
} from "@gasboost/query";
import type { PredicateExpression, RowLevelSecurity } from "@gasboost/rls";
import { ZodObject, z } from "zod";
import { CreateCommand } from "../commands/CreateCommand";
import { DeleteCommand } from "../commands/DeleteCommand";
import { UpdateCommand } from "../commands/UpdateCommand";
import { WriteAuthorization, WriteCommand } from "../commands/WriteCommand";
import { AccessableDataStore } from "../gateway/AccessableDataStore";
import { Relationable, TableByName } from "./Relationable";
import {
  RowLevelSecurityEvaluator,
  RowLevelSecurityRecord,
} from "./RowLevelSecurityEvaluator";
import { SheetRecords } from "./SheetRecords";
import { SheetTable } from "./SheetTable";

export type CurrentTable<
  T extends readonly Relationable<any>[],
  N extends T[number]["name"],
> = TableByName<T, N>;

export type CurrentSchema<
  T extends readonly Relationable<any>[],
  N extends T[number]["name"],
> = CurrentTable<T, N>["schema"];

type CreateRecord<T extends ZodObject<any>> = {
  [
    K in keyof z.infer<T> as T["shape"][K] extends {
      _def: {
        meta: {
          primary: true;
          autoIncrement: true;
        };
      };
    }
      ? never
      : K
  ]?: z.infer<T>[K];
};

type CreateParams<
  T extends readonly Relationable<any>[],
  Z extends ZodObject<any>,
> = CreateRecord<Z> & {
  relations?: CreateRelations<T>;
};

export type CurrentRecord<
  T extends readonly SheetTable<string, any>[],
  N extends T[number]["name"],
> = z.infer<CurrentSchema<T, N>>;

type CreateRelations<T extends readonly Relationable<any>[]> = Partial<{
  [K in T[number]["name"]]: WriteInput<
    T,
    K,
    CreateParams<T, TableByName<T, K>["schema"]>[]
  >;
}>;

type WritableTableName<T extends readonly Relationable<any>[]> =
  Exclude<T[number], { readonly: true }>["name"];

type WriteInput<T extends readonly Relationable<any>[], N, Input> =
  [N] extends [WritableTableName<T>] ? Input : never;

export type AfterCommitHook<T extends readonly KeyedTableDefinition[]> = (
  changes: readonly TableChange<T[number]>[],
) => void;

function snapshot<V>(value: V, sortKeys = true): V {
  if (value instanceof Date) return new Date(value.getTime()) as V;
  if (Array.isArray(value))
    return value.map((item) => snapshot(item, sortKeys)) as V;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (sortKeys) entries.sort(([left], [right]) => left.localeCompare(right));
    return Object.fromEntries(
      entries.map(([key, item]) => [key, snapshot(item, sortKeys)]),
    ) as V;
  }
  return value;
}

function copyPreloadRecords(
  records: RowLevelSecurityRecord[],
): RowLevelSecurityRecord[] {
  // Apps Script does not provide structuredClone.
  return typeof structuredClone === "function"
    ? structuredClone(records)
    : snapshot(records, false);
}

function snapshotsEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left instanceof Date || right instanceof Date) {
    return (
      left instanceof Date &&
      right instanceof Date &&
      left.getTime() === right.getTime()
    );
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => snapshotsEqual(value, right[index]))
    );
  }
  if (
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object"
  )
    return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  return (
    keys.length === Object.keys(rightRecord).length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(rightRecord, key) &&
        snapshotsEqual(leftRecord[key], rightRecord[key]),
    )
  );
}

export type SheetDBConfig<T extends readonly SheetTable<string, any>[]> = {
  afterCommit?: AfterCommitHook<T>;
  tables: T;
  gateway: AccessableDataStore;
  cacheService: GoogleAppsScript.Cache.CacheService;
  utilities: GoogleAppsScript.Utilities.Utilities;
  lockService: GoogleAppsScript.Lock.LockService;
  principal?: Record<string, unknown>;
  rowLevelSecurity?: readonly RowLevelSecurity<TableDefinition<T[number]["name"]>>[];
};

export class SheetDB<
  T extends readonly SheetTable<string, any>[],
  N extends T[number]["name"] = T[number]["name"],
> {
  private _table: TableByName<T, N>;
  private transactionEnabled = false;
  private writeDepth = 0;
  private readonly preloaded = new Map<string, RowLevelSecurityRecord[]>();
  private readonly afterCommit?: AfterCommitHook<T>;
  private changes = new Map<
    string,
    {
      table: string;
      before: Record<string, any> | null;
      after: Record<string, any> | null;
    }
  >();
  private cache: GoogleAppsScript.Cache.Cache;
  private readonly tables: T;
  private gateway: AccessableDataStore;
  private CacheService: GoogleAppsScript.Cache.CacheService;
  private readonly LockService: GoogleAppsScript.Lock.LockService;
  private Utilities: GoogleAppsScript.Utilities.Utilities;
  private readonly authorization: WriteAuthorization;

  public readonly principal: Record<string, unknown>;

  public readonly rowLevelSecurity: readonly RowLevelSecurity<
    TableDefinition<T[number]["name"]>
  >[];

  public readonly rls: RowLevelSecurityEvaluator;

  constructor(config: SheetDBConfig<T>) {
    this.tables = config.tables;
    this.afterCommit = config.afterCommit;
    this.gateway = config.gateway;
    this.gateway.registerTables?.(this.tables);
    this.CacheService = config.cacheService;
    this.Utilities = config.utilities;
    this.LockService = config.lockService;

    this._table = this.tables[0] as TableByName<T, N>;

    this.cache = this.CacheService.getScriptCache();

    this.principal = config.principal ?? {};

    this.rowLevelSecurity = config.rowLevelSecurity ?? [];

    this.rls = new RowLevelSecurityEvaluator({
      principal: this.principal,
      policies: this.rowLevelSecurity,
      load: (tableName) => this.loadRaw(tableName),
    });

    this.authorization = {
      ensureInsert: (table, records) => {
        this.rls.ensureInsert(table, records);
      },

      ensureUpdate: (table, currentRecords, nextRecords) => {
        this.rls.ensureUpdate({
          table,
          currentRecords,
          nextRecords,
          primaryKey: table.primaryKey as string,
        });
      },

      ensureDelete: (table, records) => {
        this.rls.ensureDelete(table, records);
      },
    };
  }

  /** Replaces the principal's contents while preserving its shared RLS reference. */
  public setPrincipal(principal: Record<string, unknown>): void {
    const nextPrincipal = { ...principal };

    for (const key of Object.keys(this.principal)) {
      delete this.principal[key];
    }

    Object.assign(this.principal, nextPrincipal);
  }

  public table<U extends T[number]["name"]>(name: U): SheetDB<T, U> {
    const table = this.tables.find(
      (candidate): candidate is TableByName<T, U> => candidate.name === name,
    );

    if (!table) {
      throw new Error(`Table '${name}' not found.`);
    }

    this._table = table as unknown as TableByName<T, N>;

    if (!table.readonly) this.gateway.table(table.name, table.dbId);

    return this as any;
  }

  public definition<U extends T[number]["name"]>(name: U): TableByName<T, U> {
    const table = this.tables.find(
      (candidate): candidate is TableByName<T, U> => candidate.name === name,
    );

    if (!table) {
      throw new Error(`Table '${name}' not found.`);
    }

    return table;
  }

  public create(
    params: WriteInput<T, N, CreateParams<T, CurrentSchema<T, N>>[]>,
  ): CurrentRecord<T, N>[] {
    CreateCommand.assertWritableTargets(this._table, params);
    return this.runWrite([this._table], () => this.executeCreate(params));
  }

  private executeCreate(
    params: CreateParams<T, CurrentSchema<T, N>>[],
  ): CurrentRecord<T, N>[] {
    const command = new CreateCommand(
      this.gateway,
      this._table,
      this.CacheService,
      this.Utilities,
      this.LockService,
      params,
      this.authorization,
    );

    const records = command.getDiff();

    this.rls.ensureInsert(this._table, records as RowLevelSecurityRecord[]);

    if (this.transactionEnabled) {
      this._table.cache.add(command);

      return records;
    }

    this.gateway.table(this._table.name, this._table.dbId);

    const exsist = new SheetRecords(
      this.gateway.read(),
      this._table.primaryKey as string,
    );

    command.execute(exsist, this.invalidatePreload);
    this.collectChanges(command);

    return command.getDiff();
  }

  public update(
    records: WriteInput<T, N, CurrentRecord<T, N>[]>,
  ): CurrentRecord<T, N>[] {
    this._table.assertWritable();
    return this.runWrite([this._table], () => this.executeUpdate(records));
  }

  private executeUpdate(records: CurrentRecord<T, N>[]): CurrentRecord<T, N>[] {
    const command = new UpdateCommand(
      this._table,
      this.gateway,
      this.CacheService,
      this.Utilities,
      this.LockService,
      records,
      this.authorization,
    );

    this.gateway.table(this._table.name, this._table.dbId);

    const currentRecords = this.gateway.read();

    const previewRecords = new SheetRecords(
      currentRecords,
      this._table.primaryKey as string,
    );

    const updatedRecords = command.preview(previewRecords);

    this.rls.ensureUpdate({
      table: this._table,
      currentRecords,
      nextRecords: updatedRecords,
      primaryKey: this._table.primaryKey as string,
    });

    if (this.transactionEnabled) {
      this._table.cache.add(command);

      return updatedRecords;
    }

    const executionRecords = new SheetRecords(
      currentRecords,
      this._table.primaryKey as string,
    );

    const executed = command.execute(
      executionRecords,
      this.invalidatePreload,
    );
    this.collectChanges(command);
    return executed;
  }

  public upsert(
    records: WriteInput<T, N, CurrentRecord<T, N>[]>,
  ): CurrentRecord<T, N>[] {
    CreateCommand.assertWritableTargets(this._table, records);
    return this.runWrite([this._table], () => this.executeUpsert(records));
  }

  private executeUpsert(records: CurrentRecord<T, N>[]): CurrentRecord<T, N>[] {
    this.gateway.table(this._table.name, this._table.dbId);

    const currentRecords = this.gateway.read();

    const exsist = new SheetRecords(
      currentRecords,
      this._table.primaryKey as string,
    );

    const isEmptyPrimaryKey = (value: unknown) => {
      return (
        value === null ||
        value === undefined ||
        (typeof value === "string" && value.trim().length === 0)
      );
    };

    const resultRecords = records.map(() => null) as unknown as CurrentRecord<
      T,
      N
    >[];

    const createIndexes: number[] = [];

    const updateIndexes: number[] = [];

    const createParams: Record<string, any>[] = [];

    const updateRecords: Record<string, any>[] = [];

    records.forEach((record, index) => {
      const primaryKeyValue = record[this._table.primaryKey as string];

      if (isEmptyPrimaryKey(primaryKeyValue)) {
        if (!this._table.autoNumbering) {
          throw new Error("Primary key is required for upsert.");
        }

        delete record[this._table.primaryKey as string];

        createIndexes.push(index);

        createParams.push(record);

        return;
      }

      const existing = exsist.getRecord(primaryKeyValue);

      if (existing) {
        updateIndexes.push(index);

        updateRecords.push(record);

        return;
      }

      if (this._table.autoNumbering) {
        delete record[this._table.primaryKey as string];
      }

      createIndexes.push(index);

      createParams.push(record);
    });

    const updateCommand =
      updateRecords.length > 0
        ? new UpdateCommand(
            this._table,
            this.gateway,
            this.CacheService,
            this.Utilities,
            this.LockService,
            updateRecords,
            this.authorization,
          )
        : null;

    let updatedRecords: CurrentRecord<T, N>[] = [];

    if (updateCommand) {
      updatedRecords = updateCommand.preview(exsist) as CurrentRecord<
        T,
        N
      >[];

      this.rls.ensureUpdate({
        table: this._table,
        currentRecords,
        nextRecords: updatedRecords,
        primaryKey: this._table.primaryKey as string,
      });
    }

    const createCommand =
      createParams.length > 0
        ? new CreateCommand(
            this.gateway,
            this._table,
            this.CacheService,
            this.Utilities,
            this.LockService,
            createParams,
            this.authorization,
          )
        : null;

    let createdRecords: CurrentRecord<T, N>[] = [];

    if (createCommand) {
      createdRecords = createCommand.getDiff() as CurrentRecord<T, N>[];

      this.rls.ensureInsert(
        this._table,
        createdRecords as RowLevelSecurityRecord[],
      );
    }

    if (this.transactionEnabled) {
      if (updateCommand) {
        updatedRecords.forEach((record, index) => {
          resultRecords[updateIndexes[index]] = record;
        });

        this._table.cache.add(updateCommand);
      }

      if (createCommand) {
        createdRecords.forEach((record, index) => {
          resultRecords[createIndexes[index]] = record;
        });

        this._table.cache.add(createCommand);
      }

      return resultRecords;
    }

    const insert = createCommand?.prepareInsert(exsist);

    if (updateCommand) {
      const executionRecords = new SheetRecords(
        currentRecords,
        this._table.primaryKey as string,
      );

      const executedRecords = updateCommand.execute(
        executionRecords,
        this.invalidatePreload,
      );
      this.collectChanges(updateCommand);

      executedRecords.forEach((record, index) => {
        resultRecords[updateIndexes[index]] = record as CurrentRecord<T, N>;
      });
    }

    if (createCommand && insert) {
      insert(this.invalidatePreload);
      this.collectChanges(createCommand);

      const executedRecords = createCommand.getDiff() as CurrentRecord<T, N>[];

      executedRecords.forEach((record, index) => {
        resultRecords[createIndexes[index]] = record;
      });
    }

    return resultRecords;
  }

  public delete(primaryKeyValues: WriteInput<T, N, any[]>): boolean {
    this._table.assertWritable();
    return this.runWrite([this._table], () =>
      this.executeDelete(primaryKeyValues),
    );
  }

  private executeDelete(primaryKeyValues: any[]): boolean {
    this.gateway.table(this._table.name, this._table.dbId);

    const currentRecords = this.gateway.read();

    const primaryKey = this._table.primaryKey as string;

    const targetRecords = currentRecords.filter((record) =>
      primaryKeyValues.includes(record[primaryKey]),
    );

    this.rls.ensureDelete(this._table, targetRecords);

    const command = new DeleteCommand(
      this._table,
      this.gateway,
      this.CacheService,
      this.Utilities,
      this.LockService,
      this.authorization,
      primaryKeyValues,
      this.transactionEnabled,
    );

    if (this.transactionEnabled) {
      this._table.cache.add(command);

      return true;
    }

    const records = new SheetRecords(currentRecords, primaryKey);

    command.execute(records, this.invalidatePreload);
    this.collectChanges(command);

    return true;
  }

  public query<U extends T[number]["name"]>(tableName: U): Query<T, U> {
    return new Query<T, U>(tableName);
  }

  public find(): CurrentRecord<T, N>[];

  public find<U extends T[number]["name"], J extends QueryJoins>(
    query: Query<T, U, J>,
  ): QueryResult<T, U, J>[];

  public find(
    query?: Query<T, any, any>,
  ): CurrentRecord<T, N>[] | QueryResult<T, any, any>[];

  public find(query?: Query<T, any, any>): any {
    const tableNames =
      query === undefined
        ? new Set<string>([this._table.name])
        : this.collectQueryTableNames(query);

    const rowLevelSecurity = this.loadForSelect(tableNames);

    if (query === undefined) {
      return rowLevelSecurity.read(this._table);
    }

    const evaluation = new QueryEvaluation(
      query,
      ({ parent, table, children }) => {
        const relations =
          typeof parent.relations === "object" &&
          parent.relations !== null &&
          !Array.isArray(parent.relations)
            ? parent.relations
            : {};

        return {
          ...parent,
          relations: {
            ...relations,
            [table]: children,
          },
        };
      },
    );

    return evaluation.resolve((tableName) => {
      const table = this.tables.find(
        (candidate) => candidate.name === tableName,
      );

      if (!table) {
        throw new Error(`Table '${tableName}' not found.`);
      }

      return rowLevelSecurity.read(table);
    });
  }

  /** Reads independent tables in batches, applying select RLS to every result. */
  public findMany<const Names extends readonly T[number]["name"][]>(
    tableNames: Names,
  ): { [K in Names[number]]: CurrentRecord<T, K>[] } {
    const rowLevelSecurity = this.loadForSelect(new Set(tableNames));

    return Object.fromEntries(
      [...new Set(tableNames)].map((name) => [
        name,
        rowLevelSecurity.read(this.definition(name)),
      ]),
    ) as { [K in Names[number]]: CurrentRecord<T, K>[] };
  }

  /** Fetches and retains raw records for the specified tables on this instance. */
  public preload(tableNames: readonly T[number]["name"][]): void {
    const tables = Array.from(new Set(tableNames), (name) =>
      this.definition(name),
    );
    const loaded = this.readTables(tables);

    for (const table of tables) {
      const key = `${table.dbId}:${table.name}`;
      this.preloaded.set(key, copyPreloadRecords(loaded.get(key) ?? []));
    }
  }

  /** Releases every explicitly preloaded table. */
  public clearPreload(): void {
    this.preloaded.clear();
  }

  private readonly invalidatePreload = (table: SheetTable<string, any>): void => {
    this.preloaded.delete(`${table.dbId}:${table.name}`);
  };

  private readTables(tables: readonly SheetTable<string, any>[]) {
    if (tables.length === 0) return new Map<string, RowLevelSecurityRecord[]>();

    return this.gateway.readMany(
      tables.map((table) => ({
        dbId: table.dbId,
        sheetName: table.name,
      })),
    );
  }

  private loadForSelect(tableNames: Set<string>): RowLevelSecurityEvaluator {
    this.collectRowLevelSecurityTableNames(tableNames);

    const tables = Array.from(tableNames, (name) => this.definition(name));
    const recordsByTable = new Map<string, RowLevelSecurityRecord[]>();
    const missingTables: SheetTable<string, any>[] = [];

    for (const table of tables) {
      // Reads under transaction locks must see storage, as they did before preload.
      const records = this.transactionEnabled
        ? undefined
        : this.preloaded.get(`${table.dbId}:${table.name}`);
      if (records === undefined) {
        missingTables.push(table);
      } else {
        recordsByTable.set(table.name, copyPreloadRecords(records));
      }
    }

    const loaded = this.readTables(missingTables);
    for (const table of missingTables) {
      recordsByTable.set(
        table.name,
        loaded.get(`${table.dbId}:${table.name}`) ?? [],
      );
    }

    return new RowLevelSecurityEvaluator({
      principal: this.principal,
      policies: this.rowLevelSecurity,
      load: (tableName) => {
        const records = recordsByTable.get(tableName);

        if (records === undefined) {
          throw new Error(`Table '${tableName}' was not loaded.`);
        }

        return records;
      },
    });
  }

  private collectChanges(command: WriteCommand): void {
    for (const { definition: table, change } of command.takeChanges()) {
      if (!this.afterCommit) continue;
      const { before, after } = change;
      const id = (after ?? before)![table.primaryKey as string];
      const key = JSON.stringify([table.dbId, table.name, id]);
      const previous = this.changes.get(key);
      this.changes.set(key, {
        table: table.name,
        before: previous ? previous.before : snapshot(before),
        after: snapshot(after),
      });
    }
  }

  private writeTables(
    roots: readonly SheetTable<string, any>[],
  ): SheetTable<string, any>[] {
    const tables = new Set<SheetTable<string, any>>();
    const visited = new Set<SheetTable<string, any>>();
    const visit = (table: SheetTable<string, any>) => {
      if (visited.has(table)) return;
      visited.add(table);
      if (!table.readonly) tables.add(table);
      for (const relation of table.getChildren())
        visit(relation.childTable as SheetTable<string, any>);
    };
    roots.forEach(visit);
    return [...tables].sort((a, b) =>
      `${a.dbId}:${a.name}`.localeCompare(`${b.dbId}:${b.name}`),
    );
  }

  private runWrite<R>(
    roots: readonly SheetTable<string, any>[],
    fn: () => R,
  ): R {
    if (this.writeDepth > 0) return fn();
    const releases: (() => void)[] = [];
    this.writeDepth++;
    this.changes.clear();
    try {
      for (const table of this.writeTables(roots))
        releases.push(table.holdLock(this.cache, this.Utilities, this.LockService));
      const result = fn();
      const changes = [...this.changes.values()].filter(
        (change) => !snapshotsEqual(change.before, change.after),
      );
      if (changes.length)
        this.afterCommit?.(changes as TableChange<T[number]>[]);
      return result;
    } finally {
      this.changes.clear();
      this.writeDepth--;
      releases.reverse().forEach((release) => release());
    }
  }

  public transaction<R>(fn: () => R): R {
    if (this.transactionEnabled)
      throw new Error("Nested transactions are not supported.");
    return this.runWrite(this.tables, () => {
      this.transactionEnabled = true;
      const tables = this.writeTables(this.tables);
      try {
        // Independent backups also cover nested inserts and cascade effects.
        for (const table of tables) {
          this.gateway.table(table.name, table.dbId);
          table.cache.setExsist(snapshot(this.gateway.read()));
        }
        const result = fn();
        for (const table of this.tables) {
          if (!table.readonly) this.commitTable(table);
        }
        return result;
      } catch (error) {
        for (const table of tables) this.rollbackTable(table);
        throw error;
      } finally {
        tables.forEach((table) => table.cache.clear());
        this.transactionEnabled = false;
      }
    });
  }

  public commit(table: Exclude<T[number], { readonly: true }>): void {
    this.commitTable(table);
  }

  private commitTable(table: SheetTable<string, any>): void {
    table.assertWritable();
    this.runWrite([table], () => {
      this.gateway.table(table.name, table.dbId);
      const cache = table.cache;
      if (!cache.hasExsist())
        cache.setExsist(snapshot(this.gateway.read()));
      while (cache.hasNext()) {
        // Other commands may insert/delete records in this table indirectly.
        this.gateway.table(table.name, table.dbId);
        const records = new SheetRecords(
          this.gateway.read(),
          table.primaryKey as string,
        );
        const command = cache.next();
        command.execute(records, this.invalidatePreload);
        this.collectChanges(command);
      }
    });
  }

  public rollback(table: Exclude<T[number], { readonly: true }>): void {
    this.rollbackTable(table);
  }

  private rollbackTable(table: SheetTable<string, any>): void {
    table.assertWritable();
    const cache = table.cache;

    if (!cache.hasExsist()) {
      return;
    }

    const release = table.holdLock(this.cache, this.Utilities, this.LockService);

    try {
      this.gateway.table(table.name, table.dbId);

      this.invalidatePreload(table);
      this.gateway.rewrite(cache.getExsist());
    } finally {
      release();
    }
  }

  public migrate(): void {
    for (const table of this.tables) {
      if (table.readonly) continue;
      const columns = table.schema.keyof().options;

      table.lock(this.cache, this.Utilities, this.LockService);

      try {
        this.invalidatePreload(table);
        this.gateway.setColumns(table.dbId, table.name, columns);
      } finally {
        table.releaseLock();
      }
    }
  }

  public seed<U extends WritableTableName<T>>(
    tableName: U,
    datas: z.infer<TableByName<T, NoInfer<U>>["schema"]>[],
  ): void {
    const table = this.definition(tableName);
    table.assertWritable();
    this.table(tableName);

    table.lock(this.cache, this.Utilities, this.LockService);

    try {
      if (this.gateway.count() > 0) {
        console.error(`Table '${tableName}' is not empty. Seed failed.`);

        return;
      }

      table.validateReferences(datas, this.gateway);
      this.gateway.table(table.name, table.dbId);
      if (datas.length > 0) this.invalidatePreload(table);
      this.gateway.insert(datas);
    } finally {
      table.releaseLock();
    }
  }

  public protect(): void {
    for (const table of this.tables) {
      if (table.readonly) continue;
      this.gateway.table(table.name, table.dbId);

      this.gateway.protect();
    }
  }

  public loadRaw(tableName: string): RowLevelSecurityRecord[] {
    const table = this.tables.find((candidate) => candidate.name === tableName);

    if (!table) {
      throw new Error(`Table '${tableName}' not found.`);
    }

    this.gateway.table(table.name, table.dbId);

    return this.gateway.read();
  }

  private collectQueryTableNames(
    query: Query<T, any, any>,
    tableNames = new Set<string>(),
  ): Set<string> {
    tableNames.add(query.tableName);

    for (const join of query.joins) {
      tableNames.add(join.table);

      if (join.query !== null) {
        this.collectQueryTableNames(join.query, tableNames);
      }
    }

    return tableNames;
  }

  private collectRowLevelSecurityTableNames(tableNames: Set<string>): void {
    let previousSize = -1;

    while (previousSize !== tableNames.size) {
      previousSize = tableNames.size;

      for (const tableName of Array.from(tableNames)) {
        const policy = this.rowLevelSecurity.find(
          (candidate) => candidate.table.name === tableName,
        );

        if (policy?.select === null || policy?.select === undefined) {
          continue;
        }

        this.collectPredicateTableNames(policy.select.using, tableNames);
      }
    }
  }

  private collectPredicateTableNames(
    expression: PredicateExpression,
    tableNames: Set<string>,
  ): void {
    switch (expression.type) {
      case "allow":
      case "eq":
        return;

      case "and":
      case "or":
        for (const condition of expression.conditions) {
          this.collectPredicateTableNames(condition, tableNames);
        }

        return;

      case "exists":
        tableNames.add(expression.table.name);

        this.collectPredicateTableNames(expression.condition, tableNames);

        return;
    }
  }
}
