/**
 * The service contract's wire over this server's store (#9, Stage 1): one
 * `POST /v<wireVersion>/<httpPath>` per row of the published operation table
 * (`@subzerodev/service-contract`), each dispatching to the row's `storeMethod`. Pattern:
 * Platform's `workloads/game-service/src/http-surface.ts`.
 *
 * The table is built before the listener binds -- a duplicate path, a missing schema, a
 * schema ajv cannot compile, or a request narrowing this server has no value for is a
 * startup refusal, not a route that fails on first use.
 *
 * `dispatch` is the one place a request object becomes a store call, and the REST routes in
 * `routes/session.ts` call it too, so the two surfaces cannot bind the same operation two
 * ways. It holds no game logic and no authorization: it is always handed the request's
 * `ownedStore` (`store/ownedStore.ts`), which binds every id and every `profileId` to the
 * signed-in player, so nothing a body names can reach another player's data.
 *
 * Errors answer with the contract's two-member envelope, `{ code, correlation }`. Status is
 * the contract's own mapping for every code it names; this server's content gate and
 * ownership refusals, which the contract does not name, keep the status the REST routes
 * give them (`routes/error-status.ts`); anything else is `internal_failure`.
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";
import {
  loadPublishedContract,
  type ContractPackage,
  type OperationRow,
} from "@subzerodev/service-contract";
import {
  SessionStoreError,
  type SessionStore,
} from "@the-running-dev/game-engine";
import { ContentRefusal } from "../content/admission.js";
import { OwnershipError } from "../store/ownedStore.js";
import { ERROR_STATUS } from "./error-status.js";

/**
 * The value this server supplies for each request-side narrowing: a member the contract
 * keeps off the wire, so no caller can choose it. A narrowing not listed here fails
 * `buildContractTable` -- a contract bump that narrows a new field has to decide its value
 * here rather than having it silently arrive as `undefined`.
 */
const SUPPLIED: Readonly<Record<string, unknown>> = {
  // The wire is a player's; the AI projection is not reachable through it.
  audience: "player",
};

interface BoundRow {
  readonly row: OperationRow;
  /** Positional parameter names in the store method's declaration order, or `null` when the
   *  request body is the method's single object parameter (`createSession(config)`). */
  readonly parameters: readonly string[] | null;
  readonly supplied: Readonly<Record<string, unknown>>;
  readonly responseDropped: readonly string[];
  readonly validate: ValidateFunction;
}

export interface ContractTable {
  readonly contract: ContractPackage;
  readonly rows: ReadonlyMap<string, BoundRow>;
}

export class ContractTableError extends Error {
  constructor(message: string) {
    super(`contract table: ${message}`);
    this.name = "ContractTableError";
  }
}

/** The request schema's top-level members in declaration order (the generator emits them in
 *  the order the store method declares its parameters), or `null` for a `$ref` to an object
 *  type, which is the whole of a single object parameter. */
function parameterNames(schema: Record<string, unknown>): string[] | null {
  if (typeof schema["$ref"] === "string") return null;
  const properties = schema["properties"];
  if (
    typeof properties !== "object" ||
    properties === null ||
    Array.isArray(properties)
  )
    return [];
  return Object.keys(properties);
}

export function buildContractTable(
  contract: ContractPackage = loadPublishedContract(),
): ContractTable {
  // Ajv on the 2020-12 dialect the generated set declares. `$id`/`$ref` are identifiers, never
  // fetched: no `loadSchema`, so an unresolvable reference fails compilation here.
  const ajv = new Ajv2020({
    strict: false,
    allErrors: false,
    validateFormats: false,
  });
  for (const schema of contract.schemas)
    ajv.addSchema(schema as object, schema.$id);

  const rows = new Map<string, BoundRow>();
  const paths = new Map<string, string>();
  for (const row of contract.operations) {
    const clash = paths.get(row.httpPath);
    if (clash)
      throw new ContractTableError(
        `${row.operation} and ${clash} both route to ${row.httpPath}`,
      );
    paths.set(row.httpPath, row.operation);

    for (const reference of [row.requestShape, row.responseShape]) {
      if (!contract.schemas.some((schema) => schema.$id === reference))
        throw new ContractTableError(
          `${row.operation} references ${reference}, which the contract does not carry`,
        );
    }

    let validate: ValidateFunction | undefined;
    try {
      validate = ajv.getSchema(row.requestShape);
    } catch (thrown) {
      throw new ContractTableError(
        `${row.operation}'s request schema does not compile: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
      );
    }
    if (!validate)
      throw new ContractTableError(
        `${row.operation}'s request schema does not compile`,
      );

    const supplied: Record<string, unknown> = {};
    for (const narrowing of row.narrowings) {
      if (narrowing.side !== "request") continue;
      if (!(narrowing.field in SUPPLIED))
        throw new ContractTableError(
          `${row.operation} narrows ${narrowing.field} off the wire, and this server supplies no value for it`,
        );
      supplied[narrowing.field] = SUPPLIED[narrowing.field];
    }

    const requestSchema = contract.schemas.find(
      (schema) => schema.$id === row.requestShape,
    )!;
    rows.set(row.operation, {
      row,
      parameters: parameterNames(requestSchema as Record<string, unknown>),
      supplied,
      responseDropped: row.narrowings
        .filter((narrowing) => narrowing.side === "response")
        .map((narrowing) => narrowing.field),
      validate,
    });
  }
  return { contract, rows };
}

/**
 * The row's store method, called with `args` bound the way the contract projects it: the whole
 * object for a single object parameter, otherwise each request member in its declared position.
 * Returns the store's own result -- REST callers keep their response shapes; the wire applies
 * the row's response narrowings itself (`project`). A `SessionStoreError` propagates unchanged.
 */
export async function dispatch(
  table: ContractTable,
  store: SessionStore,
  operation: string,
  args: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  const bound = table.rows.get(operation);
  if (!bound) throw new Error(`no contract row for ${operation}`);
  const method = (
    store as unknown as Record<string, (...a: unknown[]) => unknown>
  )[bound.row.storeMethod];
  if (typeof method !== "function")
    throw new Error(`the store declares no ${bound.row.storeMethod}`);
  const filled = { ...args, ...bound.supplied };
  // An `undefined` in a non-final slot stays in that slot -- dropping it would shift every
  // later argument left; the method reads it as an omitted optional parameter either way.
  const positional =
    bound.parameters === null
      ? [filled]
      : bound.parameters.map((name) => filled[name]);
  return method.apply(store, positional);
}

/** The row's response narrowings applied, and `void` coerced to the `null` a void method's
 *  response schema promises (`deleteSave`). */
function project(bound: BoundRow, value: unknown): unknown {
  if (value === undefined) return null;
  if (
    bound.responseDropped.length === 0 ||
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  )
    return value;
  return Object.fromEntries(
    Object.entries(value).filter(
      ([member]) => !bound.responseDropped.includes(member),
    ),
  );
}

class MalformedPayload extends Error {
  constructor() {
    super("malformed_payload");
    this.name = "MalformedPayload";
  }
}

/** The status and code the wire answers an error with. */
export function wireErrorFor(
  contract: ContractPackage,
  error: unknown,
): { status: number; code: string } {
  const mapped = (code: string) =>
    contract.statusMapping.entries.find((entry) => entry.code === code)?.status;

  let code: string;
  let fallback: number | undefined;
  if (error instanceof MalformedPayload) code = "malformed_payload";
  else if (error instanceof OwnershipError) code = "forbidden";
  else if (error instanceof ContentRefusal) {
    code = error.code;
    fallback = error.status;
  } else if (error instanceof SessionStoreError) code = error.code;
  else {
    // A framework refusal of the request itself (unparseable JSON, an unsupported content
    // type) carries a 4xx; the store was never reached.
    const status = (error as { statusCode?: unknown } | null)?.statusCode;
    code =
      typeof status === "number" && status >= 400 && status < 500
        ? "malformed_payload"
        : "internal_failure";
  }

  const status = mapped(code) ?? ERROR_STATUS[code] ?? fallback;
  if (status === undefined)
    return {
      status: mapped("internal_failure") ?? 500,
      code: "internal_failure",
    };
  return { status, code };
}

/**
 * Registers one route per row, inside its own scope so the wire's error envelope does not
 * replace the REST routes' `{ error: { operation, code } }`. `preHandler` is the REST routes'
 * own `[auth, owned]` -- the wire reaches the store only through `request.store`.
 */
export function registerContractSurface(
  app: FastifyInstance,
  table: ContractTable,
  preHandler: preHandlerHookHandler[],
): void {
  const { contract } = table;
  app.register(async (scope) => {
    scope.setErrorHandler((error, request, reply) => {
      const { status, code } = wireErrorFor(contract, error);
      if (code === "internal_failure") request.log.error(error);
      reply.code(status);
      reply.header("x-correlation-id", request.id);
      reply.type("application/json");
      return reply.send(JSON.stringify({ code, correlation: request.id }));
    });

    for (const bound of table.rows.values()) {
      scope.post(
        `/${contract.wireVersion}/${bound.row.httpPath}`,
        { preHandler },
        async (request, reply) => {
          const body = request.body ?? {};
          if (!bound.validate(body)) {
            request.log.info(
              { operation: bound.row.operation, errors: bound.validate.errors },
              "contract request refused",
            );
            throw new MalformedPayload();
          }
          const value = await dispatch(
            table,
            request.store,
            bound.row.operation,
            body as Record<string, unknown>,
          );
          reply.header("x-correlation-id", request.id);
          reply.type("application/json");
          return reply.send(JSON.stringify(project(bound, value)));
        },
      );
    }
  });
}
