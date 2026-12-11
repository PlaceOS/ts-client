import { assert, unreachable } from './assert.ts';
import { scopedLog, type LogFunction } from './log.ts';
import { PAGE_KEYS, pageInfo } from './pagination.ts';
import type { Result } from './result.ts';
import {
    checkRequest,
    isRecord,
    json,
    parseResponse,
    type AnySchema,
    type Input,
    type JsonValue,
    type Output,
    type SchemaError,
    type Simplify,
} from './schema.ts';

export const TIMEOUT_MS_DEFAULT = 30_000;
export const RESPONSE_BYTES_MAX_DEFAULT = 64 * 1024 * 1024;
/** A stream can send empty chunks. This stops a read loop that does not get closer to the end. */
export const RESPONSE_READS_MAX = 1 << 20;
/** A `credential` auth can renew after a 401 or a 511. The request then goes again one time. */
export const AUTH_ATTEMPTS_MAX = 2;

/** Sends the requests. It has the signature of the global `fetch`, so a test can replace it. */
export type FetchFunction = (url: string, init: RequestInit) => Promise<Response>;

/** What one request sends to tell the server who it is. */
export type Credential =
    | { readonly kind: 'none' }
    /** Sends `Authorization: Bearer <token>`. */
    | { readonly kind: 'bearer'; readonly token: string }
    /** Sends `X-API-Key: <key>`. */
    | { readonly kind: 'api_key'; readonly key: string };

/** How the client tells the server who it is. */
export type Auth =
    | { readonly kind: 'none' }
    /**
     * Sends `Authorization: Bearer <token>`. The client calls `token` before each request, so the
     * application can refresh the token. `null` means that no token is available.
     */
    | { readonly kind: 'bearer'; readonly token: () => string | null | Promise<string | null> }
    /** Sends `X-API-Key: <key>`. */
    | { readonly kind: 'api_key'; readonly key: string }
    /**
     * Asks `credential` before each request. `null` means that no credential is available. After a
     * 401 or a 511, the client calls `rejected` with the status and the credential that the server
     * rejected. If it returns `true`, the client sends the request again, one time.
     * `createAuthSession` makes this auth.
     */
    | {
          readonly kind: 'credential';
          readonly credential: () => Promise<Credential | null>;
          readonly rejected: (status: 401 | 511, credential: Credential) => Promise<boolean>;
      };

export interface ClientConfig {
    /** The origin of the server, for example `https://placeos.example.com`. `''` is this origin. */
    readonly base_url: string;
    readonly auth: Auth;
    /** Headers to add to each request. */
    readonly headers?: Readonly<Record<string, string>>;
    /** The default time limit of a request, from the start to the end of the response body. */
    readonly timeout_ms?: number;
    /** The maximum size of a response body. A larger body gives a `response_too_large` error. */
    readonly response_bytes_max?: number;
    readonly fetch?: FetchFunction;
    /**
     * `zero` fills a missing required field of a response with its empty value, such as `''`.
     * Only for mock data, such as the mock endpoints of `@placeos/ts-client/compat`.
     */
    readonly missing_fields?: 'error' | 'zero';
    /**
     * Answers calls without a request, for tests and a mock mode. `@placeos/ts-client/mock` has
     * one with a typed handler for each endpoint.
     */
    readonly mock?: CallMock;
    /** Gets a debug log entry for each call. See `LogFunction`. */
    readonly log?: LogFunction;
    /**
     * Selects the organisation of each request. The client calls it before each request. It adds
     * the ID as `organisation_id` to each operation that has that parameter, when the input does
     * not give one. `null` or `''` sends no selection, so the server uses the organisation of the
     * login domain. The client never adds it to `domains.update`, where it moves the domain.
     */
    readonly organisation_id?: () => string | null;
}

/**
 * Gives the answer to a call, or `null` to send the request. The client parses the data with the
 * response schema of the operation, as it parses a response of the server. A missing required
 * field gets its empty value.
 */
export type CallMock = (call: {
    readonly name: string;
    readonly input: Readonly<Record<string, unknown>>;
}) => Promise<MockAnswer> | null;

export interface MockAnswer {
    readonly status: number;
    readonly headers: Headers;
    /** The JSON data. For an operation without a response schema: a string, bytes or nothing. */
    readonly data: unknown;
}

/** The settings that each request uses. Make one with `createClient`. */
export interface Client {
    readonly base_url: string;
    readonly auth: Auth;
    readonly headers: Readonly<Record<string, string>>;
    readonly timeout_ms: number;
    readonly response_bytes_max: number;
    readonly fetch: FetchFunction;
    readonly missing_fields: 'error' | 'zero';
    readonly mock: CallMock | null;
    readonly log: LogFunction | null;
    readonly organisation_id: (() => string | null) | null;
}

export interface CallOptions {
    /** The client for this request. Without it, the call uses the client of `configure`. */
    readonly client?: Client;
    /** Cancels the request. */
    readonly signal?: AbortSignal;
    /** Replaces the `timeout_ms` of the client for this request. */
    readonly timeout_ms?: number;
}

/** A request that failed for an expected reason. Each kind is a different action for the caller. */
export type CallError =
    /** The auth had no token or credential. */
    | { readonly kind: 'auth_missing' }
    /** The `signal` of the caller cancelled the request. */
    | { readonly kind: 'aborted' }
    | { readonly kind: 'timeout'; readonly timeout_ms: number }
    /** The request did not get a response, for example because the network is down. */
    | { readonly kind: 'network'; readonly message: string }
    | { readonly kind: 'response_too_large'; readonly bytes_max: number }
    /**
     * The server sent a status that is not 2xx. `message` is the `error` field of a JSON body.
     * `text` is a body that is not JSON, such as the compiler output of `drivers.recompile`. The
     * body is read up to `response_bytes_max`, as a 2xx body is.
     */
    | {
          readonly kind: 'http';
          readonly status: number;
          readonly message: string | null;
          readonly body: JsonValue | null;
          readonly text: string | null;
      }
    /** The server sent a 2xx body that does not match the schema of the operation. */
    | {
          readonly kind: 'response_invalid';
          readonly status: number;
          readonly path: string;
          readonly expected: string;
      };

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * The response of an operation without a response schema. `text` gives the body as a string, and
 * `bytes` gives it as a `Uint8Array`, for files and images.
 */
export type RawResponse = 'text' | 'bytes';

/**
 * One endpoint of the API, as data. The generated functions call `call` with an operation.
 *
 * `params` is an object schema with the path parameters and the query parameters. `response` is
 * the schema of the body or, when the API document gives no schema, a `RawResponse`.
 */
export interface Operation<
    P extends AnySchema,
    B extends AnySchema | null,
    R extends AnySchema | RawResponse,
> {
    readonly method: HttpMethod;
    /** The path template, for example `/api/engine/v2/zones/{id}`. */
    readonly path: string;
    readonly path_keys: readonly string[];
    readonly params: P;
    readonly body: B;
    /** The schema of the response data, or a `RawResponse` for an operation without one. */
    readonly response: R;
    /** The namespace and the function, for example `zones.show`. */
    readonly name: string;
    /**
     * The query name of a parameter that has another key in the input. A query parameter named
     * `body` is an example, because `body` of the input is the request body.
     */
    readonly wire_names?: Readonly<Record<string, string>>;
    /**
     * The path keys that take the rest of the path, such as the path on a device for the device
     * proxy. Their value can have slashes, which separate segments, and each segment is encoded.
     * A `?` starts the query string for the other server, which the client sends as it is.
     */
    readonly glob_keys?: readonly string[];
    /**
     * The server sends the request on to another server, such as a device, and returns its
     * response. A 401 or a 511 can come from that server, so the client does not renew the
     * credential and does not send the request again.
     */
    readonly pass_through?: boolean;
}

export type AnyOperation = Operation<AnySchema, AnySchema | null, AnySchema | RawResponse>;

/**
 * The input of an operation: the path and query parameters, and `body` if it has one.
 *
 * The `null` check is first, and on a tuple. Without `strictNullChecks`, `null extends AnySchema`
 * is true, so the order `B extends AnySchema` would ask for a body on each operation.
 */
export type OperationInput<O> =
    O extends Operation<infer P, infer B, AnySchema | RawResponse>
        ? [B] extends [null]
            ? Input<P>
            : B extends AnySchema
              ? Simplify<Input<P> & { readonly body: Input<B> }>
              : never
        : never;

/** The data of a successful response of an operation. */
export type OperationData<O> =
    O extends Operation<AnySchema, AnySchema | null, infer R>
        ? [R] extends ['text']
            ? string
            : [R] extends ['bytes']
              ? Uint8Array
              : R extends AnySchema
                ? Output<R>
                : never
        : never;

export interface Reply<T> {
    readonly status: number;
    readonly headers: Headers;
    readonly data: T;
}

/**
 * The reply of an operation with an `offset` parameter, such as `zones.query`: one page of a list.
 *
 * ```ts
 * let result = await zones.query({ limit: 100 });
 * while (result.ok) {
 *     show(result.value.data);
 *     const next = result.value.next();
 *     if (next === null) break;
 *     result = await next;
 * }
 * ```
 */
export interface PageReply<O, T> extends Reply<T> {
    /**
     * Requests the next page: the same input with the position of the `Link` header (`offset`,
     * `cursor` and `recurrence`). Each field of `options` replaces that field of the request that
     * gave this page, and the other fields stay, also `client` and `signal`. `null` on the last
     * page, and when the link goes back to this page or an earlier one, so that a loop over the
     * pages ends.
     */
    next(options?: CallOptions): Promise<CallResult<O>> | null;
}

/** The reply of an operation: a `PageReply` when the operation has an `offset` parameter. */
export type OperationReply<O> = 'offset' extends keyof OperationInput<O>
    ? PageReply<O, OperationData<O>>
    : Reply<OperationData<O>>;

export type CallResult<O> = Result<OperationReply<O>, CallError>;

/** Checks the client settings once, so that each request can trust them. */
export function createClient(config: ClientConfig): Client {
    assert(!config.base_url.endsWith('/'), 'the base_url has no trailing slash');
    const timeout_ms = config.timeout_ms ?? TIMEOUT_MS_DEFAULT;
    assertPositiveInteger(timeout_ms, 'timeout_ms');
    const response_bytes_max = config.response_bytes_max ?? RESPONSE_BYTES_MAX_DEFAULT;
    assertPositiveInteger(response_bytes_max, 'response_bytes_max');
    if (config.auth.kind === 'api_key') {
        assert(config.auth.key.length > 0, 'the API key is not empty');
    }
    // A browser stops `fetch` with "Illegal invocation" when `this` is not the global object.
    const fetchFunction: FetchFunction =
        config.fetch ?? ((url, init) => globalThis.fetch(url, init));
    return Object.freeze({
        base_url: config.base_url,
        auth: config.auth,
        headers: Object.freeze({ ...config.headers }),
        timeout_ms,
        response_bytes_max,
        fetch: fetchFunction,
        missing_fields: config.missing_fields ?? 'error',
        mock: config.mock ?? null,
        log: config.log ?? null,
        organisation_id: config.organisation_id ?? null,
    });
}

/**
 * The client of `configure`, so that an application does not give its client to each call. It is
 * the one module state of the core. The mock registries of `compat` and `mock` are the others.
 */
let configured_client: Client | null = null;

/**
 * Makes the client that each call uses when its options have no `client`. Call it once, when the
 * application starts. A second call replaces the client.
 *
 * ```ts
 * configure({ base_url: '', auth: { kind: 'bearer', token: () => getToken() } });
 * const result = await zones.show({ id: 'zone-1234' });
 * ```
 */
export function configure(config: ClientConfig): Client {
    configured_client = createClient(config);
    return configured_client;
}

/** Defines an operation. It checks the definition when the module loads. */
export function operation<
    P extends AnySchema,
    B extends AnySchema | null,
    R extends AnySchema | RawResponse,
>(definition: Operation<P, B, R>): Operation<P, B, R> {
    assert(definition.path.startsWith('/'), 'the path starts with a slash');
    // `staff.` is the prefix of the staff API.
    assert(/^(staff\.)?\w+\.\w+$/.test(definition.name), 'the name is <namespace>.<function>');
    assert(definition.params.node.kind === 'object', 'the params schema is an object');
    // `[^{}]` cannot match a brace, so the match is linear also for a path with many braces.
    const template_keys = [...definition.path.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]);
    assert(
        template_keys.join() === definition.path_keys.join(),
        `the path keys of ${definition.path} are in path_keys`,
    );
    for (const key of definition.glob_keys ?? []) {
        assert(definition.path_keys.includes(key), `the glob key "${key}" is a path key`);
    }
    return definition;
}

/**
 * Sends a request for `operation` and parses the response.
 *
 * An expected failure, such as a network error, is in the result. An input that does not match the
 * schema is a programmer error, and the call throws. A call without a client, from `options` or
 * from `configure`, is also a programmer error.
 */
export async function call<O extends AnyOperation>(
    operation: O,
    input: OperationInput<O>,
    options: CallOptions = {},
): Promise<CallResult<O>> {
    // Read the client before the first `await`, so the whole request uses one client.
    const client = options.client ?? configured_client;
    assert(client !== null, 'configure() ran before this call, or the options have a client');
    const result = await request(client, operation, input, options);
    // `send` parsed the data with `operation.response`, which gives `OperationData<O>` its type.
    // `paged` gives the reply a `next` when `OperationReply<O>` is a `PageReply`.
    return result as CallResult<O>;
}

/** A reply before `call` gives it the types of its operation. */
interface RawPage extends Reply<unknown> {
    next(options?: CallOptions): Promise<RawResult> | null;
}
type RawResult = Result<Reply<unknown> | RawPage, CallError>;

/** Sends the request. The reply of an operation with an `offset` parameter gets `next`. */
async function request(
    client: Client,
    operation: AnyOperation,
    input: unknown,
    options: CallOptions,
): Promise<RawResult> {
    const started_ms = Date.now();
    const sent = await send(client, operation, input, options);
    logOutcome(client, operation, sent, Date.now() - started_ms);
    if (!sent.ok || !paged(operation)) return sent;
    const reply = sent.value;
    const next = (next_options: CallOptions = {}) =>
        nextPage(client, operation, input, reply.headers, { ...options, ...next_options });
    return { ok: true, value: { ...reply, next } };
}

/** The status or the error of a call, without its input or data. */
function logOutcome(
    client: Client,
    operation: AnyOperation,
    result: Result<Reply<unknown>, CallError>,
    duration_ms: number,
): void {
    if (client.log === null) return;
    const log = scopedLog('http', { sink: client.log });
    const call_data = { name: operation.name, method: operation.method, duration_ms };
    if (result.ok) {
        const status = result.value.status;
        log.debug(`${operation.name}: ${status} in ${duration_ms} ms`, { ...call_data, status });
        return;
    }
    const error = result.error;
    const status = error.kind === 'http' ? ` ${error.status}` : '';
    const message = `${operation.name}: ${error.kind}${status} in ${duration_ms} ms`;
    // The caller sent the abort: debug. The server answered: a warning. No answer, such as a
    // timeout: an error.
    if (error.kind === 'aborted') log.debug(message, { ...call_data, error });
    else if (error.kind === 'http') log.warn(message, { ...call_data, error });
    else log.error(message, { ...call_data, error });
}

/** `true` when the operation has an `offset` parameter, so that its reply is a page. */
function paged(operation: AnyOperation): boolean {
    const node = operation.params.node;
    return node.kind === 'object' && node.keys.has('offset');
}

/**
 * The request of the next page: the input with the position of the `Link` header (`offset`,
 * `cursor` and `recurrence`) in place of its own. `null` when the link has no position, when the
 * operation does not have its parameters, and when the position is this page or an earlier one.
 */
function nextPage(
    client: Client,
    operation: AnyOperation,
    input: unknown,
    headers: Headers,
    options: CallOptions,
): Promise<RawResult> | null {
    assert(isRecord(input), 'the input is an object');
    const node = operation.params.node;
    assert(node.kind === 'object', 'the parameters are an object');
    const position = pageInfo(headers).next_page;
    if (position === null) return null;
    const next: Record<string, unknown> = { ...input };
    for (const key of PAGE_KEYS) {
        delete next[key];
        const value = position[key];
        if (value === undefined) continue;
        // An older client cannot send a parameter that the server added later.
        if (!node.keys.has(key)) return null;
        next[key] = value;
    }
    // A link back to this page or an earlier one would make a loop over the pages endless. A
    // cursor is opaque, so only a link to the same cursor is found. A `null` cursor is no cursor.
    if (PAGE_KEYS.every((key) => next[key] === input[key])) return null;
    if (position.cursor === undefined && (input['cursor'] ?? null) === null) {
        const offset = typeof input['offset'] === 'number' ? input['offset'] : 0;
        const recurrence = typeof input['recurrence'] === 'number' ? input['recurrence'] : 0;
        const next_offset = position.offset ?? 0;
        if (next_offset < offset) return null;
        if (next_offset === offset && (position.recurrence ?? 0) <= recurrence) return null;
    }
    return request(options.client ?? client, operation, next, options);
}

async function send(
    client: Client,
    operation: AnyOperation,
    input: unknown,
    options: CallOptions,
): Promise<Result<Reply<unknown>, CallError>> {
    assert(isRecord(input), 'the input is an object');
    const selected = selectOrganisation(client, operation, input);
    const { body, ...params } = selected;

    // Check the data immediately before it leaves the program, as a pair to the response parse.
    const params_checked = checkRequest(operation.params, params);
    assertValid(params_checked, `the parameters of ${operation.method} ${operation.path}`);
    assert(isRecord(params_checked.value), 'the checked parameters are an object');
    const url = buildUrl(client.base_url, operation, params_checked.value);
    let body_text: string | null = null;
    if (operation.body === null) {
        assert(body === undefined, `${operation.method} ${operation.path} has no body`);
    } else {
        const body_checked = checkRequest(operation.body, body);
        assertValid(body_checked, `the body of ${operation.method} ${operation.path}`);
        body_text = JSON.stringify(body_checked.value);
    }

    const timeout_ms = options.timeout_ms ?? client.timeout_ms;
    assertPositiveInteger(timeout_ms, 'timeout_ms');
    // One deadline for the call. The credential, a renewal and each fetch share it, so a slow
    // login cannot make the call take longer than `timeout_ms`.
    const deadline_ms = Date.now() + timeout_ms;
    const signal = options.signal;

    // A mock gets the input after the checks, so a test finds the same errors as the server. Its
    // answer has the same limits as a response: the deadline, the signal and the size. It starts
    // in `waitWithin`, so that an aborted call does not leave its promise without a handler.
    const mock = client.mock;
    if (mock !== null) {
        const answered = await waitWithin(
            () => Promise.resolve(mock({ name: operation.name, input: selected })),
            deadline_ms,
            signal,
        );
        if (!answered.ok) return limitError(answered.error, timeout_ms);
        // `null`: the mock does not answer this call, so the request goes to the server.
        if (answered.value !== null) {
            scopedLog('http', { sink: client.log }).debug(
                `${operation.name}: answered by the mock`,
            );
            return mockResult(operation, answered.value, client.response_bytes_max);
        }
    }
    // Each attempt gets the credential again, because a `rejected` auth can renew it.
    let response: Fetched | null = null;
    for (let attempt = 0; attempt < AUTH_ATTEMPTS_MAX; attempt += 1) {
        const auth = client.auth;
        const credential = await waitWithin(() => resolveCredential(auth), deadline_ms, signal);
        if (!credential.ok) return limitError(credential.error, timeout_ms);
        if (credential.value === null) return { ok: false, error: { kind: 'auth_missing' } };
        const headers = new Headers(client.headers);
        headers.set('Accept', 'application/json');
        if (body_text !== null) headers.set('Content-Type', 'application/json');
        setCredentialHeader(headers, credential.value);
        // On a redirect to another origin, `fetch` removes `Authorization` but keeps `X-API-Key`.
        // So with an API key, a redirect is a `network` error. The API has no redirect operations.
        // The key can also come from the `headers` of the client.
        const redirect: RequestRedirect = headers.has('X-API-Key') ? 'error' : 'follow';
        const init = { method: operation.method, headers, body: body_text, redirect };
        const remaining_ms = deadline_ms - Date.now();
        if (remaining_ms <= 0) return { ok: false, error: { kind: 'timeout', timeout_ms } };
        const limits = {
            timeout_ms: remaining_ms,
            bytes_max: client.response_bytes_max,
            ...(signal === undefined ? {} : { signal }),
        };
        const fetched = await fetchBody(client.fetch, url, init, limits);
        if (!fetched.ok) return limitError(fetched.error, timeout_ms);
        response = fetched.value;

        const status = response.status;
        if (client.auth.kind !== 'credential' || operation.pass_through === true) break;
        if (status !== 401 && status !== 511) break;
        if (attempt + 1 >= AUTH_ATTEMPTS_MAX) break;
        const credential_auth = client.auth;
        const used = credential.value;
        const log = scopedLog('http', { sink: client.log });
        log.info(`${operation.name}: ${status}, renewing the credential`);
        const renewed = await waitWithin(
            () => renewCredential(credential_auth, status, used),
            deadline_ms,
            signal,
        );
        if (!renewed.ok) return limitError(renewed.error, timeout_ms);
        if (!renewed.value) break;
    }
    assert(response !== null, 'the request was sent');

    if (!response.ok) return { ok: false, error: httpError(response.status, response.bytes) };

    const reply = { status: response.status, headers: response.headers };
    if (isRaw(operation.response)) {
        return { ok: true, value: { ...reply, data: rawData(operation.response, response.bytes) } };
    }
    const parsed = successJson(reply.status, response.bytes);
    if (!parsed.ok) {
        return {
            ok: false,
            error: { kind: 'response_invalid', status: reply.status, path: '$', expected: 'JSON' },
        };
    }
    const data = parseResponse(operation.response, parsed.value, {
        missing_fields: client.missing_fields,
    });
    if (!data.ok) {
        return {
            ok: false,
            error: { kind: 'response_invalid', status: reply.status, ...data.error },
        };
    }
    return { ok: true, value: { ...reply, data: data.value } };
}

/**
 * Operations where `organisation_id` is not a selection. On `domains.update` it moves the domain to
 * that organisation.
 */
const ORGANISATION_MOVES: ReadonlySet<string> = new Set(['domains.update']);

/**
 * The input with the organisation of the client, when the operation has an `organisation_id`
 * parameter and the input does not give one. An input with `organisation_id: null` sends none.
 */
function selectOrganisation(
    client: Client,
    operation: AnyOperation,
    input: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
    if (client.organisation_id === null || input['organisation_id'] !== undefined) return input;
    const node = operation.params.node;
    assert(node.kind === 'object', 'the params schema is an object');
    if (!node.keys.has('organisation_id') || ORGANISATION_MOVES.has(operation.name)) return input;
    const id = client.organisation_id();
    if (id === null || id === '') return input;
    return { ...input, organisation_id: id };
}

/**
 * The error of a status that is not 2xx. A JSON body goes in `body`, and its `error` field in
 * `message`. Another body, such as plain text or HTML, goes in `text`. An empty body gives none.
 */
function httpError(status: number, bytes: Uint8Array): Extract<CallError, { kind: 'http' }> {
    const parsed = decodeJson(bytes);
    const body = parsed.ok ? parseResponse(json(), parsed.value) : null;
    const error_body = body !== null && body.ok ? body.value : null;
    const message =
        isRecord(error_body) && typeof error_body['error'] === 'string'
            ? error_body['error']
            : null;
    const text = parsed.ok || bytes.length === 0 ? null : new TextDecoder().decode(bytes);
    return { kind: 'http', status, message, body: error_body, text };
}

/** The result of a mock answer. The data goes through JSON, as the data of a response does. */
function mockResult(
    operation: AnyOperation,
    answer: MockAnswer,
    bytes_max: number,
): Result<Reply<unknown>, CallError> {
    const reply = { status: answer.status, headers: answer.headers };
    const raw = isRaw(operation.response);
    const bytes =
        answer.data instanceof Uint8Array
            ? answer.data
            : new TextEncoder().encode(
                  // A mock of an operation without a schema gives the body as text, or nothing.
                  raw && (typeof answer.data === 'string' || answer.data === undefined)
                      ? (answer.data ?? '')
                      : (JSON.stringify(answer.data) ?? 'null'),
              );
    if (bytes.length > bytes_max) {
        return { ok: false, error: { kind: 'response_too_large', bytes_max } };
    }
    if (answer.status < 200 || answer.status > 299) {
        return { ok: false, error: httpError(answer.status, bytes) };
    }
    if (isRaw(operation.response)) {
        return { ok: true, value: { ...reply, data: rawData(operation.response, bytes) } };
    }
    const parsed = successJson(reply.status, bytes);
    if (!parsed.ok) {
        return {
            ok: false,
            error: { kind: 'response_invalid', status: reply.status, path: '$', expected: 'JSON' },
        };
    }
    const data = parseResponse(operation.response, parsed.value, { missing_fields: 'zero' });
    if (!data.ok) {
        return {
            ok: false,
            error: { kind: 'response_invalid', status: reply.status, ...data.error },
        };
    }
    return { ok: true, value: { ...reply, data: data.value } };
}

/**
 * Puts the path parameters in the path template and the other parameters in the query string.
 *
 * The server reads an array parameter as one comma-separated value, so items must not contain
 * commas.
 */
function buildUrl(
    base_url: string,
    operation: AnyOperation,
    params: Readonly<Record<string, unknown>>,
): string {
    let path = operation.path;
    // The query string of a glob parameter, for the other server. See `glob_keys`.
    let glob_query = '';
    for (const key of operation.path_keys) {
        let text = queryScalar(params[key]);
        const glob = operation.glob_keys?.includes(key) === true;
        const mark = glob ? text.indexOf('?') : -1;
        if (mark >= 0) {
            glob_query = text.slice(mark + 1);
            text = text.slice(0, mark);
            assert(!glob_query.includes('#'), `the query of "${key}" has no #`);
        }
        // An empty segment sends the request to a different endpoint, such as the collection.
        // `encodeURIComponent` keeps dots, and URL parsing removes `.` and `..` segments.
        assert(text.length > 0, `the path parameter "${key}" is not empty`);
        const segments = glob ? text.split('/') : [text];
        for (const segment of segments) {
            assert(
                segment !== '.' && segment !== '..',
                `the path parameter "${key}" has no . or .. segment`,
            );
        }
        path = path.replace(`{${key}}`, () => segments.map(encodeURIComponent).join('/'));
    }

    const node = operation.params.node;
    assert(node.kind === 'object', 'the params schema is an object');
    const query = new URLSearchParams();
    for (const field of node.fields) {
        if (operation.path_keys.includes(field.key)) continue;
        const value = params[field.key];
        if (value === undefined || value === null) continue;
        const name = operation.wire_names?.[field.key] ?? field.key;
        if (Array.isArray(value)) {
            const items: readonly unknown[] = value;
            query.append(name, items.map(queryScalar).join(','));
        } else {
            query.append(name, queryScalar(value));
        }
    }
    // The parameters of the operation come first: the server reads the first value of a name, so
    // a device query cannot replace a parameter such as `organisation_id`.
    const query_text = [query.toString(), glob_query].filter((part) => part.length > 0).join('&');
    if (query_text.length === 0) return `${base_url}${path}`;
    return `${base_url}${path}?${query_text}`;
}

function queryScalar(value: unknown): string {
    if (typeof value === 'string') return value;
    assert(
        typeof value === 'number' || typeof value === 'boolean',
        'a parameter is a string, a number or a boolean',
    );
    return String(value);
}

/** The response of `fetchBody`, with the whole body. */
export interface Fetched {
    readonly status: number;
    readonly ok: boolean;
    readonly headers: Headers;
    readonly bytes: Uint8Array;
}

/** The errors of `fetchBody`. These are the errors of the transport, not of the server. */
export type FetchError = Extract<
    CallError,
    { readonly kind: 'aborted' | 'timeout' | 'network' | 'response_too_large' }
>;

export interface FetchLimits {
    readonly timeout_ms: number;
    readonly bytes_max: number;
    readonly signal?: AbortSignal;
}

/**
 * Sends one request and reads the whole body, in the time and size limits. `fetch` and the body
 * stream throw for operating errors, and this converts them to values.
 *
 * The client and the auth session use it. The generated functions use `call`.
 */
export async function fetchBody(
    fetchFunction: FetchFunction,
    url: string,
    init: Omit<RequestInit, 'signal'>,
    limits: FetchLimits,
): Promise<Result<Fetched, FetchError>> {
    assertPositiveInteger(limits.timeout_ms, 'timeout_ms');
    assertPositiveInteger(limits.bytes_max, 'bytes_max');
    // The caller can cancel while an earlier step waits, such as the credential of the auth.
    if (isAborted(limits.signal)) return { ok: false, error: { kind: 'aborted' } };
    const timeout_signal = AbortSignal.timeout(limits.timeout_ms);
    const signal =
        limits.signal === undefined
            ? timeout_signal
            : AbortSignal.any([limits.signal, timeout_signal]);
    let response: Response;
    let bytes: Result<Uint8Array, 'too_large'>;
    try {
        response = await fetchFunction(url, { ...init, signal });
        bytes = await readBody(response, limits.bytes_max);
    } catch (error) {
        if (isAborted(limits.signal)) return { ok: false, error: { kind: 'aborted' } };
        if (timeout_signal.aborted) {
            return { ok: false, error: { kind: 'timeout', timeout_ms: limits.timeout_ms } };
        }
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, error: { kind: 'network', message } };
    }
    if (!bytes.ok) {
        return { ok: false, error: { kind: 'response_too_large', bytes_max: limits.bytes_max } };
    }
    return {
        ok: true,
        value: {
            status: response.status,
            ok: response.ok,
            headers: response.headers,
            bytes: bytes.value,
        },
    };
}

/**
 * Starts `work`, and waits for it until `deadline_ms` or until `signal` cancels. The work itself
 * goes on, because it can be shared, such as one renewal of the auth for many calls.
 *
 * It starts the work only after the checks, so a cancelled call starts no work, and no promise is
 * left without a handler.
 */
async function waitWithin<T>(
    work: () => Promise<T>,
    deadline_ms: number,
    signal: AbortSignal | undefined,
): Promise<Result<T, 'aborted' | 'timeout'>> {
    if (isAborted(signal)) return { ok: false, error: 'aborted' };
    const remaining_ms = deadline_ms - Date.now();
    if (remaining_ms <= 0) return { ok: false, error: 'timeout' };
    const promise = work();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<Result<T, 'aborted' | 'timeout'>>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, error: 'timeout' }), remaining_ms);
        onAbort = () => resolve({ ok: false, error: 'aborted' });
        signal?.addEventListener('abort', onAbort, { once: true });
        // `work` can abort the signal before the listener exists, such as a mock of a test.
        if (isAborted(signal)) resolve({ ok: false, error: 'aborted' });
    });
    const settled = promise.then((value): Result<T, 'aborted' | 'timeout'> => ({
        ok: true,
        value,
    }));
    try {
        return await Promise.race([settled, stopped]);
    } finally {
        clearTimeout(timer);
        if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
    }
}

/** A limit of the whole call. The error gives the time limit of the call, not of one step. */
function limitError(
    error: FetchError | 'aborted' | 'timeout',
    timeout_ms: number,
): { readonly ok: false; readonly error: FetchError } {
    if (error === 'aborted') return { ok: false, error: { kind: 'aborted' } };
    if (error === 'timeout') return { ok: false, error: { kind: 'timeout', timeout_ms } };
    if (error.kind === 'timeout') return { ok: false, error: { kind: 'timeout', timeout_ms } };
    return { ok: false, error };
}

/**
 * Reads the state of the signal now. The compiler keeps a narrowed `signal.aborted` across an
 * `await`, but the value can change while the code waits.
 */
function isAborted(signal: AbortSignal | undefined): boolean {
    return signal?.aborted === true;
}

/**
 * The credential that `auth` gives now, or `null`. The client and the realtime client use it. A
 * `token` or `credential` function of the application that throws gives `null`, so the call gives
 * `auth_missing` and does not reject.
 */
export async function resolveCredential(auth: Auth): Promise<Credential | null> {
    try {
        return await credentialOf(auth);
    } catch {
        return null;
    }
}

/**
 * Calls `rejected` of a `credential` auth, as a method of the auth, so that it can use `this`. A
 * callback that throws or rejects gives `false`: no new credential, so the call gives the 401 or
 * the 511.
 */
export async function renewCredential(
    auth: Extract<Auth, { readonly kind: 'credential' }>,
    status: 401 | 511,
    credential: Credential,
): Promise<boolean> {
    try {
        return await auth.rejected(status, credential);
    } catch {
        return false;
    }
}

async function credentialOf(auth: Auth): Promise<Credential | null> {
    switch (auth.kind) {
        case 'none':
            return { kind: 'none' };
        case 'bearer': {
            const token = await auth.token();
            return token === null ? null : { kind: 'bearer', token };
        }
        case 'api_key':
            return { kind: 'api_key', key: auth.key };
        case 'credential':
            return auth.credential();
        default:
            return unreachable(auth);
    }
}

function setCredentialHeader(headers: Headers, credential: Credential): void {
    switch (credential.kind) {
        case 'none':
            return;
        case 'bearer':
            headers.set('Authorization', `Bearer ${credential.token}`);
            return;
        case 'api_key':
            headers.set('X-API-Key', credential.key);
            return;
        default:
            unreachable(credential);
    }
}

/** Reads the body, but stops at `bytes_max` bytes. The caller converts a throw to a value. */
async function readBody(
    response: Response,
    bytes_max: number,
): Promise<Result<Uint8Array, 'too_large'>> {
    const length_text = response.headers.get('content-length');
    if (length_text !== null) {
        const length = Number(length_text);
        if (Number.isSafeInteger(length) && length > bytes_max) {
            await response.body?.cancel();
            return { ok: false, error: 'too_large' };
        }
    }
    if (response.body === null) return { ok: true, value: new Uint8Array(0) };

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (let read = 0; read < RESPONSE_READS_MAX; read += 1) {
        const chunk = await reader.read();
        if (chunk.done) {
            const bytes = new Uint8Array(size);
            let offset = 0;
            for (const part of chunks) {
                bytes.set(part, offset);
                offset += part.byteLength;
            }
            assert(offset === size, 'the chunks fill the body');
            return { ok: true, value: bytes };
        }
        size += chunk.value.byteLength;
        if (size > bytes_max) {
            await reader.cancel();
            return { ok: false, error: 'too_large' };
        }
        chunks.push(chunk.value);
    }
    await reader.cancel();
    return { ok: false, error: 'too_large' };
}

function isRaw(response: AnySchema | RawResponse): response is RawResponse {
    return response === 'text' || response === 'bytes';
}

/** The data of an operation without a schema. Bytes that are not UTF-8 become U+FFFD in text. */
function rawData(response: RawResponse, bytes: Uint8Array): string | Uint8Array {
    return response === 'bytes' ? bytes : new TextDecoder().decode(bytes);
}

/**
 * The JSON of a 2xx body. A 204 has no body, so it is `null`. The generator makes the response
 * schema nullable when the document has a 204, such as `staff.calendars.availability`. For another
 * operation, `null` does not match the schema, so the 204 is a `response_invalid`.
 */
function successJson(status: number, bytes: Uint8Array): Result<unknown, 'json_invalid'> {
    return status === 204 ? { ok: true, value: null } : decodeJson(bytes);
}

/** `JSON.parse` throws on bad input. This converts the exception to a value. */
export function decodeJson(bytes: Uint8Array): Result<unknown, 'json_invalid'> {
    try {
        return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
    } catch {
        return { ok: false, error: 'json_invalid' };
    }
}

function assertValid<T>(
    result: Result<T, SchemaError>,
    subject: string,
): asserts result is { readonly ok: true; readonly value: T } {
    if (result.ok) return;
    assert(false, `${subject} match the schema. At ${result.error.path}: ${result.error.expected}`);
}

function assertPositiveInteger(value: number, name: string): void {
    assert(Number.isSafeInteger(value), `${name} is an integer`);
    assert(value > 0, `${name} is more than zero`);
}
