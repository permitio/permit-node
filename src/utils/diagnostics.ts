import axios, {
  AxiosError,
  AxiosHeaders,
  type AxiosRequestConfig,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import { constants } from 'node:os';

import { ApiErrorCode } from '#src/openapi/types/api-error-code';

const REDACTED = '[REDACTED]';
const MAX_TEXT = 1024;
const MAX_ITEMS = 8;
// How many distinct request values, and how much of their text, privacy collection holds before
// failing closed. Containers and duplicates are not counted.
const MAX_PRIVATE_VALUES = 512;
const MAX_PRIVATE_CHARACTERS = 65_536;
// How many nodes privacy collection walks, and the longest serialized request body it parses.
const MAX_PRIVATE_NODES = 16_384;
const MAX_PRIVATE_INPUT = 1_048_576;
// A request value shorter than this, unless it is a credential, is removed only where it stands as
// a whole token: removing "1", "node" or "A" wherever they occur would garble every diagnostic.
const MIN_PRIVATE_VALUE_LENGTH = 8;
// Letters, digits and underscores join a token; anything else separates tokens.
const WORD_CHARACTER = /[\p{L}\p{N}_]/u;
const BODY_FIELDS = new Set(['message', 'detail', 'error_code', 'code', 'msg', 'errors']);
// The codes the API contract lists. They are fixed constants, so they are kept even when request
// privacy could not be collected completely.
const API_ERROR_CODES = new Set<string>(Object.values(ApiErrorCode));
// The code for an answer that has a `detail` text and no code, by its HTTP status.
const PLAIN_DETAIL_CODES = new Map<number | undefined, string>([
  [404, ApiErrorCode.NotFound],
  [409, ApiErrorCode.DuplicateEntity],
]);
// The fields of a validation issue's context that hold the API's own rule.
const RULE_FIELDS = ['pattern', 'expected', 'enum_values', 'permitted'];
// How many characters of text one copied body, or the details of one error, keep.
const MAX_CHARACTERS = 2048;
// How many parts of a validation issue's location are kept.
const MAX_LOCATION = 32;
const REQUEST_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'content-length',
  'content-type',
  'user-agent',
  'x-permit-sdk-language',
  'x-permit-sdk-version',
  'x-timeout-policy',
  'x-wait-timeout',
]);
const RESPONSE_HEADERS = new Set(['content-type', 'content-length', 'retry-after']);
const TRANSPORT_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;
// Node names OpenSSL failures ERR_SSL_<reason> and its own TLS failures ERR_TLS_<name>.
const TLS_CODE = /^ERR_(?:SSL|TLS)_/u;
// Codes Node, its DNS/TLS layers and Axios set on transport failures. They are fixed constants,
// so they are kept even when request privacy could not be collected completely. The X.509 names
// are Node's certificate verification codes (deps/ncrypto, X509Pointer::ErrorCode).
const TRANSPORT_CODES = new Set([
  ...Object.keys(constants.errno),
  'EAI_AGAIN',
  'EAI_FAIL',
  'EAI_NODATA',
  'EAI_NONAME',
  'ENOTFOUND',
  'ETIMEOUT',
  'ESERVFAIL',
  'ECONNREFUSED',
  'ERR_BAD_OPTION',
  'ERR_BAD_OPTION_VALUE',
  'ERR_BAD_REQUEST',
  'ERR_BAD_RESPONSE',
  'ERR_CANCELED',
  'ERR_DEPRECATED',
  'ERR_FR_TOO_MANY_REDIRECTS',
  'ERR_INVALID_URL',
  'ERR_NETWORK',
  'ERR_NOT_SUPPORT',
  'ERR_SOCKET_CONNECTION_TIMEOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_CRL',
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'UNABLE_TO_DECRYPT_CRL_SIGNATURE',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
  'CERT_SIGNATURE_FAILURE',
  'CRL_SIGNATURE_FAILURE',
  'CERT_NOT_YET_VALID',
  'CERT_HAS_EXPIRED',
  'CRL_NOT_YET_VALID',
  'CRL_HAS_EXPIRED',
  'ERROR_IN_CERT_NOT_BEFORE_FIELD',
  'ERROR_IN_CERT_NOT_AFTER_FIELD',
  'ERROR_IN_CRL_LAST_UPDATE_FIELD',
  'ERROR_IN_CRL_NEXT_UPDATE_FIELD',
  'OUT_OF_MEM',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_CHAIN_TOO_LONG',
  'CERT_REVOKED',
  'INVALID_CA',
  'PATH_LENGTH_EXCEEDED',
  'INVALID_PURPOSE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'HOSTNAME_MISMATCH',
]);

/** Values removed from diagnostics, and whether collecting them stayed within its bounds. */
interface CollectedSecrets {
  /** Credentials and longer request values, removed wherever they occur. */
  values: string[];
  /** Request values shorter than 8 characters, removed only where they stand as a whole token. */
  tokens: string[];
  complete: boolean;
}
/** A plain list holds credentials, such as the SDK token. */
type SecretContext = readonly string[] | CollectedSecrets;
/**
 * Where a value came from. A credential is removed wherever it occurs, at any length. A response
 * value outside the description, such as a FastAPI `loc` or `ctx`, is the server's own data, so
 * only one of 8 or more characters is collected.
 */
type SecretSource = 'credential' | 'request' | 'response';

/** One field that the API refused in a request. */
export interface ApiValidationIssue {
  /**
   * Where the field is: the request part, such as `body` or `query`, then each object key or array
   * index on the way to the field.
   */
  readonly loc: readonly (string | number)[];
  /** What is wrong with the field. */
  readonly msg: string;
  /** The kind of failure, such as `missing` or `string_too_short`. */
  readonly type: string;
}

/** What the API's answer says about a failure besides its message, sanitized and bounded. */
interface ApiErrorDetails {
  errorCode?: string;
  errorId?: string;
  title?: string;
  supportLink?: string;
  additionalInfo?: unknown;
  validationErrors?: readonly ApiValidationIssue[];
}

/** The details read from the raw error body, kept for the snapshot that no longer has them. */
const errorDetails = new WeakMap<object, ApiErrorDetails>();

const failurePrivacyKey = Symbol.for('permitio.diagnostics.failurePrivacy.v1');

/**
 * Returns the request privacy registry every loaded SDK copy, such as its CommonJS and ES module
 * entry points, shares on `host`, adding it as a locked property when there is none yet.
 *
 * @internal
 * @param host - Object the registry is kept on: `globalThis` for the SDK.
 * @returns The shared registry.
 * @throws TypeError When `host` holds anything but a locked WeakMap under the registry key.
 */
export function sharedFailurePrivacy(host: object): WeakMap<object, CollectedSecrets> {
  const descriptor = Object.getOwnPropertyDescriptor(host, failurePrivacyKey);
  if (descriptor) {
    const value: unknown = descriptor.value;
    if (
      !('value' in descriptor) ||
      !(value instanceof WeakMap) ||
      descriptor.enumerable ||
      descriptor.writable ||
      descriptor.configurable
    ) {
      throw new TypeError(
        'Permit diagnostic privacy state is incompatible; load compatible SDK entry points.',
      );
    }
    return value;
  }
  const registry = new WeakMap<object, CollectedSecrets>();
  Object.defineProperty(host, failurePrivacyKey, {
    value: registry,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return registry;
}

const failurePrivacy = sharedFailurePrivacy(globalThis);

function incompleteSecrets(): CollectedSecrets {
  return { values: [], tokens: [], complete: false };
}

function collectedSecrets(context: SecretContext): Readonly<CollectedSecrets> {
  return 'complete' in context ? context : { values: [...context], tokens: [], complete: true };
}

/**
 * Drops short request values, for text that does not come from the request: one found there is a
 * coincidence. Credentials of any length and longer request values are still removed from it.
 *
 * @param context - Secrets collected for a request.
 * @returns The same secrets without request values shorter than 8 characters.
 */
export function withoutShortValues(context: SecretContext): CollectedSecrets {
  return { ...collectedSecrets(context), tokens: [] };
}

function mergeDiagnosticSecrets(left: SecretContext, right: SecretContext): CollectedSecrets {
  const contexts = [collectedSecrets(left), collectedSecrets(right)];
  if (contexts.some((context) => !context.complete)) return incompleteSecrets();
  const result: CollectedSecrets = { values: [], tokens: [], complete: true };
  const seen = new Set<string>();
  let characters = 0;
  // A value known both ways stays one removed wherever it occurs.
  for (const kind of ['values', 'tokens'] as const) {
    for (const context of contexts) {
      for (const value of context[kind]) {
        if (!value || seen.has(value)) continue;
        characters += value.length;
        if (seen.size >= MAX_PRIVATE_VALUES || characters > MAX_PRIVATE_CHARACTERS) {
          return incompleteSecrets();
        }
        seen.add(value);
        result[kind].push(value);
      }
    }
  }
  return result;
}

/**
 * Records bounded request privacy without changing the caller's thrown object or retaining
 * requests.
 *
 * @internal
 * @param error - Original adapter, interceptor or retry-hook failure.
 * @param secrets - Request-private values; reused failures merge conservatively within fixed
 *   bounds.
 */
export function recordDiagnosticSecrets(error: unknown, secrets: SecretContext): void {
  if ((typeof error === 'object' && error !== null) || typeof error === 'function') {
    failurePrivacy.set(error, mergeDiagnosticSecrets(secrets, failurePrivacy.get(error) ?? []));
  }
}

/** The secrets recorded for a failure. A primitive one cannot carry any, so it fails closed. */
function recordedSecrets(error: unknown): SecretContext {
  if ((typeof error === 'object' && error !== null) || typeof error === 'function') {
    return failurePrivacy.get(error) ?? [];
  }
  return ['string', 'number', 'boolean'].includes(typeof error) ? incompleteSecrets() : [];
}

/**
 * Recovers request privacy for unchanged caller failures at public error boundaries.
 *
 * @internal
 * @param error - Failure returned by an SDK-owned transport or a directly supplied cause.
 * @param secrets - Additional known values, including the SDK token.
 * @returns Bounded request privacy; uninspectable primitive failures fail closed.
 */
export function diagnosticErrorSecrets(
  error: unknown,
  secrets: SecretContext = [],
): CollectedSecrets {
  const privacy = mergeDiagnosticSecrets(secrets, recordedSecrets(error));
  return axios.isAxiosError<unknown>(error) ? diagnosticRequestSecrets(error, privacy) : privacy;
}

function isWordCharacter(character: string | undefined): boolean {
  return character !== undefined && WORD_CHARACTER.test(character);
}

/** Whether `text` holds `spelling` at `start` with no letter, digit or underscore beside it. */
function isWholeToken(text: string, start: number, spelling: string): boolean {
  return !isWordCharacter(text[start - 1]) && !isWordCharacter(text[start + spelling.length]);
}

/** Whether the `length` characters at `start` lie inside one redaction marker. */
function isInsideMarker(text: string, start: number, length: number): boolean {
  for (let marker = Math.max(0, start + length - REDACTED.length); marker <= start; marker++) {
    if (text.startsWith(REDACTED, marker)) return true;
  }
  return false;
}

/** Replaces `spelling` between the markers already in `text`, which are never changed. */
function replaceOutsideMarkers(text: string, spelling: string, wholeToken: boolean): string {
  return text
    .split(REDACTED)
    .map((segment) => {
      if (!wholeToken) return segment.split(spelling).join(REDACTED);
      let result = '';
      let from = 0;
      let at = segment.indexOf(spelling);
      while (at !== -1) {
        if (isWholeToken(segment, at, spelling)) {
          result += `${segment.slice(from, at)}${REDACTED}`;
          from = at + spelling.length;
          at = segment.indexOf(spelling, from);
        } else at = segment.indexOf(spelling, at + 1);
      }
      return result + segment.slice(from);
    })
    .join(REDACTED);
}

/** Whether `spelling` occurs outside the markers, as a whole token when `wholeToken` is set. */
function occursOutsideMarkers(text: string, spelling: string, wholeToken: boolean): boolean {
  for (let at = text.indexOf(spelling); at !== -1; at = text.indexOf(spelling, at + 1)) {
    if (isInsideMarker(text, at, spelling.length)) continue;
    if (!wholeToken || isWholeToken(text, at, spelling)) return true;
  }
  return false;
}

function redactPrivateValues(value: string, secrets: SecretContext): string {
  const privacy = collectedSecrets(secrets);
  if (value.length > 65_536 || !privacy.complete) return REDACTED;
  const removals = [
    ...privacy.values.map((secret) => ({ secret, wholeToken: false })),
    ...privacy.tokens.map((secret) => ({ secret, wholeToken: true })),
  ].toSorted((left, right) => right.secret.length - left.secret.length);
  let text = value;
  for (const { secret, wholeToken } of removals) {
    if (!secret) continue;
    // Axios and URLSearchParams both write a space as `+`, but escape different characters.
    const spellings = new Set([
      secret,
      JSON.stringify(secret).slice(1, -1),
      secret.replaceAll(' ', '+'),
    ]);
    try {
      spellings.add(encodeURIComponent(secret));
      spellings.add(encodeURI(secret));
      spellings.add(new URLSearchParams([['v', secret]]).toString().slice(2));
    } catch {
      // Lone surrogates have no valid URI spelling; the literal secret is still removed.
    }
    for (const spelling of spellings) {
      if (text.includes(spelling)) text = replaceOutsideMarkers(text, spelling, wholeToken);
    }
    // A removal can re-form a value next to a marker, and mixed percent spellings survive it.
    // Either way the value is still readable, so the whole text is withheld.
    const readable = text.includes('%')
      ? text.replaceAll(/(?:%[0-9a-f]{2})+/giu, (encoded) =>
          Buffer.from(encoded.replaceAll('%', ''), 'hex').toString('utf8'),
        )
      : text;
    if ([...spellings].some((spelling) => occursOutsideMarkers(readable, spelling, wholeToken))) {
      return REDACTED;
    }
  }
  return text;
}

/**
 * Parses a request URL the way Node and Axios read an absolute one, and a request path against
 * a placeholder origin. Resolving every value against an `http:` base would read
 * `http:/user:pass@host` as a path that keeps its user information.
 *
 * @param value - Absolute URL, in any spelling the URL parser accepts, or a request path.
 * @returns The parsed URL.
 * @throws TypeError When neither form parses.
 */
function parseRequestUrl(value: string): URL {
  return URL.canParse(value) ? new URL(value) : new URL(value, 'http://diagnostic.invalid/');
}

/**
 * Returns a bounded URL with user information, query values and fragments removed.
 *
 * @param value - Absolute HTTP(S) URL or relative request path.
 * @param secrets - Values removed before URL normalization or output truncation.
 * @returns A safe route, or a redaction marker for invalid input.
 */
export function diagnosticUrl(value: string, secrets: SecretContext = []): string {
  value = redactPrivateValues(value, secrets);
  if (value === REDACTED) return REDACTED;
  try {
    const absolute = URL.canParse(value);
    const url = parseRequestUrl(value);
    if (!['http:', 'https:'].includes(url.protocol)) return REDACTED;
    const path = url.pathname.replaceAll(/permit_key_[\w-]+/giu, REDACTED);
    if (absolute) return `${url.protocol}//${url.host}${path}`.slice(0, MAX_TEXT);
    return (value.startsWith('/') ? path : path.replace(/^\//u, '')).slice(0, MAX_TEXT);
  } catch {
    return REDACTED;
  }
}

/**
 * Bounds text and removes supplied secrets, bearer credentials and URL credential components.
 * Control characters, such as line breaks and terminal escape sequences, become spaces.
 *
 * @param value - Description to sanitize, including valid strings with unpaired surrogates.
 * @param secrets - Known private values; incomplete collection redacts the entire description.
 * @returns Bounded text that contains none of the supplied values or credential URL components.
 */
export function diagnosticText(value: string, secrets: SecretContext = []): string {
  let text = redactPrivateValues(value, secrets);
  text = text
    .replaceAll(/https?:\/\/[^\s<>"']+/giu, (url) => diagnosticUrl(url))
    .replaceAll(/\b(?:Bearer|Basic)\s+[^\s,;"']+/giu, REDACTED)
    .replaceAll(/permit_key_[\w-]+/giu, REDACTED)
    .replaceAll(/\b(?:api[_-]?key|token|password|secret)\s*[:=]\s*[^\s,;"']+/giu, REDACTED)
    .replaceAll(/\p{Cc}/gu, ' ');
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)} [truncated]` : text;
}

/**
 * Collects string and numeric values that may be echoed in diagnostics without invoking getters.
 * Credentials, and request values of 8 or more characters, are removed wherever they occur;
 * shorter request values only where they stand as a whole token, so `admin` is removed from
 * `role admin` but `administrator` stays readable.
 *
 * @param value - Request data, parameters, credentials or omitted response fields. A string is
 *   collected as it is spelled, so `98765432109876543210` is not read as a rounded number; one
 *   that is JSON, such as a header or query value, also by the values it holds.
 * @param source - `credential` for Basic auth, URL user information and request headers;
 *   `response` for response headers and omitted response fields, whose values shorter than
 *   8 characters are not collected.
 * @returns Private values and whether the bounded traversal could inspect every value safely.
 */
export function diagnosticSecrets(
  value: unknown,
  source: SecretSource = 'request',
): CollectedSecrets {
  const result: CollectedSecrets = { values: [], tokens: [], complete: true };
  const seen = new Set<object>();
  const collected = new Set<string>();
  let nodes = MAX_PRIVATE_NODES;
  let characters = MAX_PRIVATE_CHARACTERS;
  function visit(item: unknown, depth: number): void {
    if (!result.complete) return;
    if (nodes-- <= 0 || depth > 12) {
      result.complete = false;
      return;
    }
    if (typeof item === 'number' && Number.isFinite(item)) item = String(item);
    if (typeof item === 'string') {
      if (!item || collected.has(item)) return;
      if (source === 'response' && item.length < MIN_PRIVATE_VALUE_LENGTH) return;
      characters -= item.length;
      if (characters < 0 || collected.size >= MAX_PRIVATE_VALUES) result.complete = false;
      else {
        collected.add(item);
        const wholeToken = source === 'request' && item.length < MIN_PRIVATE_VALUE_LENGTH;
        (wholeToken ? result.tokens : result.values).push(item);
      }
      return;
    }
    if (item === null || typeof item !== 'object' || seen.has(item)) return;
    seen.add(item);
    for (const key of Object.keys(item)) {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (descriptor && 'value' in descriptor) visit(descriptor.value, depth + 1);
      else result.complete = false;
      if (!result.complete) return;
    }
  }
  visit(value, 0);
  if (typeof value === 'string') {
    const parsed = parsedJson(value);
    if (parsed !== value) visit(parsed, 0);
  }
  return result;
}

/**
 * Reads a string as JSON, such as a serialized request body.
 *
 * @param value - Text up to 1 MiB; longer text is not parsed.
 * @returns The parsed value, or `value` itself when it is not JSON or is too long to parse.
 */
function parsedJson(value: string): unknown {
  if (value.length > MAX_PRIVATE_INPUT) return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/**
 * Collects the response values a shown text must not repeat: every field except the descriptions.
 *
 * @param value - Response body.
 * @param secrets - Private values known already.
 * @param published - More top-level fields that are shown, so their values are not private.
 * @returns All private values, and whether the body could be read within the bounds.
 */
function omittedResponseSecrets(
  value: unknown,
  secrets: SecretContext,
  published: readonly string[] = [],
): CollectedSecrets {
  const privacy: CollectedSecrets = { values: [], tokens: [], complete: true };
  let fields = 64;
  function collectOmitted(item: unknown, depth: number): void {
    if (item === null || typeof item !== 'object') return;
    if (depth >= 4) {
      privacy.complete = false;
      return;
    }
    if (Array.isArray(item)) {
      if (item.length > MAX_ITEMS) {
        privacy.complete = false;
        return;
      }
      const keys = Object.keys(item);
      if (keys.length > MAX_ITEMS) {
        privacy.complete = false;
        return;
      }
      for (const key of keys) {
        const field = Object.getOwnPropertyDescriptor(item, key);
        const index = Number(key);
        if (
          !field ||
          !('value' in field) ||
          !Number.isInteger(index) ||
          index < 0 ||
          String(index) !== key ||
          index >= item.length
        ) {
          privacy.complete = false;
          return;
        }
      }
      for (let index = 0; index < Math.min(item.length, MAX_ITEMS); index++) {
        const field = Object.getOwnPropertyDescriptor(item, String(index));
        if (field && 'value' in field) collectOmitted(field.value, depth + 1);
        else privacy.complete = false;
      }
      return;
    }
    for (const key of Object.keys(item)) {
      if (depth === 0 && published.includes(key)) continue;
      if (fields-- <= 0) {
        privacy.complete = false;
        return;
      }
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor || !('value' in descriptor)) {
        privacy.complete = false;
        continue;
      }
      if (BODY_FIELDS.has(key)) collectOmitted(descriptor.value, depth + 1);
      else {
        const isIssueContext = key === 'ctx' && Array.isArray(ownValue(item, 'loc'));
        const omitted = isIssueContext ? withoutRule(descriptor.value) : descriptor.value;
        const found = diagnosticSecrets(omitted, 'response');
        privacy.values.push(...found.values);
        privacy.complete &&= found.complete && privacy.values.length <= MAX_PRIVATE_VALUES;
      }
    }
  }
  collectOmitted(value, 0);
  return mergeDiagnosticSecrets(secrets, privacy);
}

/**
 * Retains bounded error-description fields while excluding private response attributes.
 *
 * @param value - Untrusted JSON or text response body.
 * @param secrets - Known private values to remove from retained descriptions.
 * @returns A bounded diagnostic body. The shape differs from the raw response and is unknown.
 */
export function diagnosticBody(value: unknown, secrets: SecretContext = []): unknown {
  let characters = MAX_CHARACTERS;
  function sanitize(text: string, privacy: CollectedSecrets): string {
    if (characters === 0) return REDACTED;
    const shown = diagnosticText(text, privacy).slice(0, characters);
    characters -= shown.length;
    return shown;
  }
  return boundedCopy(value, omittedResponseSecrets(value, secrets), sanitize, BODY_FIELDS);
}

/** Sanitizes one text of a value that has a limit for all its texts. */
type TextSanitizer = (text: string, privacy: CollectedSecrets) => string;

/**
 * Copies a JSON value within fixed bounds, without its private values.
 *
 * @param value - Untrusted JSON value.
 * @param privacy - Private values to remove from its text, numbers and field names.
 * @param sanitize - Sanitizes and bounds its texts and field names.
 * @param fields - The only object fields to keep; without it, the first ones of each object.
 * @returns The copy, with a redaction marker for each part that is withheld.
 */
function boundedCopy(
  value: unknown,
  privacy: CollectedSecrets,
  sanitize: TextSanitizer,
  fields?: ReadonlySet<string>,
): unknown {
  let remaining = 16;
  function visit(item: unknown, depth: number): unknown {
    if (remaining-- <= 0) return REDACTED;
    if (item === null || item === undefined || typeof item === 'boolean') return item;
    if (typeof item === 'number') {
      return Number.isFinite(item) && diagnosticText(String(item), privacy) === String(item)
        ? item
        : REDACTED;
    }
    if (typeof item === 'string') return sanitize(item, privacy);
    if (typeof item !== 'object' || depth >= 4) return REDACTED;
    if (Array.isArray(item)) {
      const array: unknown[] = [];
      for (let index = 0; index < Math.min(item.length, MAX_ITEMS); index++) {
        const field = Object.getOwnPropertyDescriptor(item, String(index));
        array.push(field && 'value' in field ? visit(field.value, depth + 1) : REDACTED);
      }
      return array;
    }
    const copy = new Map<string, unknown>();
    for (const key of fields ?? Object.keys(item).slice(0, MAX_ITEMS)) {
      const field = Object.getOwnPropertyDescriptor(item, key);
      if (field && 'value' in field) {
        let name = key;
        if (!fields) name = remaining > 0 ? sanitize(key, privacy) : REDACTED;
        copy.set(name, visit(field.value, depth + 1));
      }
    }
    return Object.fromEntries(copy);
  }
  return visit(value, 0);
}

/** Reads a field of a JSON object, without running an accessor. */
function ownValue(item: unknown, key: string): unknown {
  if (item === null || typeof item !== 'object') return undefined;
  const field = Object.getOwnPropertyDescriptor(item, key);
  return field && 'value' in field ? field.value : undefined;
}

/**
 * Returns the code for a body that has a `detail` text and no error code. A 404 that has only the
 * text `Not Found` has no code: the API also answers a route that does not exist with it.
 */
function plainDetailCode(status: number | undefined, body: unknown): string | undefined {
  const detail = ownValue(body, 'detail');
  if (typeof detail !== 'string') return undefined;
  // A body with a detail is an object.
  const isUnknownRoute =
    status === 404 && detail === 'Not Found' && Object.keys(body as object).length === 1;
  return isUnknownRoute ? undefined : PLAIN_DETAIL_CODES.get(status);
}

/** The ID of a request, from the `X-Request-ID` header of its answer. */
function requestId(headers: unknown): string | undefined {
  const entries = Object.entries(headers ?? {});
  const id: unknown = entries.find(([name]) => name.toLowerCase() === 'x-request-id')?.[1];
  return typeof id === 'string' && id ? id : undefined;
}

/**
 * Reads what the API says about a failure besides its message: the fields of a body in the shape
 * of the contract's `ErrorDetails` or `HTTPValidationError`, the code for a plain `detail` text,
 * and the ID in the response header when the body has none. Call it before
 * {@link diagnosticRequestSecrets}, which records every value of the body as private.
 *
 * @param error - Original failure, with its raw body.
 * @param secrets - Additional known credentials, including the SDK token.
 * @returns Sanitized details; a field the answer does not have is absent. All their texts share
 *   one limit, and a text that is longer than what is left of it is withheld as a whole.
 */
function readErrorDetails(error: AxiosError<unknown>, secrets: SecretContext): ApiErrorDetails {
  const { response } = error;
  const body = response?.data;
  const sentCode = ownValue(body, 'error_code');
  const isDetailed = typeof sentCode === 'string';
  const code = isDetailed ? sentCode : plainDetailCode(response?.status, body);
  const sentId = isDetailed ? ownValue(body, 'id') : undefined;
  const id = typeof sentId === 'string' && sentId ? sentId : requestId(response?.headers);
  const issues = validationIssues(ownValue(body, 'detail'));
  if (code === undefined && id === undefined && issues.length === 0) return {};
  const recorded = mergeDiagnosticSecrets(secrets, failurePrivacy.get(error) ?? []);
  // The API repeats the error's ID in a response header.
  const known = headerSecrets(response?.headers, requestSecrets(error.config, recorded), id);
  let characters = MAX_CHARACTERS;
  function sanitize(text: string, privacy: CollectedSecrets): string {
    if (text.length > characters) return REDACTED;
    characters -= text.length;
    return diagnosticText(text, privacy);
  }
  const published = isDetailed ? ['id', 'title', 'support_link'] : [];
  const privacy = omittedResponseSecrets(body, known, published);
  const details: ApiErrorDetails = {};
  if (code !== undefined) {
    details.errorCode = API_ERROR_CODES.has(code) ? code : sanitize(code, privacy);
  }
  if (id !== undefined) details.errorId = sanitize(id, privacy);
  if (issues.length > 0) {
    const others = omittedResponseSecrets(body, known, ['detail']);
    details.validationErrors = sanitizedIssues(issues, others, sanitize);
  }
  if (!isDetailed) return details;
  const title = ownValue(body, 'title');
  const link = ownValue(body, 'support_link');
  const info = ownValue(body, 'additional_info');
  if (typeof title === 'string') details.title = sanitize(title, privacy);
  if (typeof link === 'string') details.supportLink = sanitize(link, privacy);
  if (info !== undefined && info !== null) {
    const others = omittedResponseSecrets(body, known, [...published, 'additional_info']);
    details.additionalInfo = boundedCopy(info, others, sanitize);
  }
  return details;
}

/** An entry of an `HTTPValidationError` body, with every field the contract requires. */
interface RawValidationIssue {
  loc: readonly unknown[];
  msg: string;
  type: string;
  /** What the entry can repeat from the request: the refused input and the failure's context. */
  echoed: readonly unknown[];
}

/** Copies the context of a validation issue without the API's own rule, running no accessor. */
function withoutRule(context: unknown): unknown {
  if (context === null || typeof context !== 'object') return context;
  const fields = Object.entries(Object.getOwnPropertyDescriptors(context));
  return Object.defineProperties(
    {},
    Object.fromEntries(fields.filter(([name]) => !RULE_FIELDS.includes(name))),
  );
}

function validationIssues(detail: unknown): RawValidationIssue[] {
  if (!Array.isArray(detail)) return [];
  return Array.from({ length: detail.length }, (_, index) => {
    const entry = ownValue(detail, String(index));
    const loc = ownValue(entry, 'loc');
    const msg = ownValue(entry, 'msg');
    const type = ownValue(entry, 'type');
    if (!Array.isArray(loc) || typeof msg !== 'string' || typeof type !== 'string') return [];
    const context = withoutRule(ownValue(entry, 'ctx'));
    return [{ loc, msg, type, echoed: [ownValue(entry, 'input'), context] }];
  }).flat();
}

/**
 * Keeps the contract's location, message and type of the first entries. The refused input and the
 * context are left out, and the kept texts do not repeat them, except the API's own rule.
 */
function sanitizedIssues(
  issues: readonly RawValidationIssue[],
  secrets: CollectedSecrets,
  sanitize: TextSanitizer,
): ApiValidationIssue[] {
  const echoed = issues.map((issue) => issue.echoed);
  const privacy = mergeDiagnosticSecrets(secrets, diagnosticSecrets(echoed, 'response'));
  return issues.slice(0, MAX_ITEMS).map(({ loc, msg, type }) => ({
    loc: loc.slice(0, MAX_LOCATION).map((part) => locationPart(part, privacy, sanitize)),
    msg: sanitize(msg, privacy),
    type: sanitize(type, privacy),
  }));
}

function locationPart(
  part: unknown,
  privacy: CollectedSecrets,
  sanitize: TextSanitizer,
): string | number {
  if (typeof part === 'string') return sanitize(part, privacy);
  // An array index is not request data, so a short request value equal to it is not removed.
  const isShown =
    typeof part === 'number' &&
    sanitize(String(part), withoutShortValues(privacy)) === String(part);
  return isShown ? part : REDACTED;
}

/**
 * Returns the API's error details that a snapshot's body no longer has.
 *
 * @param snapshot - What {@link diagnosticApiError} returned.
 * @returns Sanitized details; empty when the failure had none.
 */
export function diagnosticErrorDetails(snapshot: AxiosError<unknown>): Readonly<ApiErrorDetails> {
  return errorDetails.get(snapshot) ?? {};
}

/**
 * Makes the failure for a 2xx answer whose body is not JSON. The body is left out of it: a cut-off
 * answer holds personal data that cannot be told from a description.
 *
 * @param response - The answer.
 * @returns An Axios error with the code that Axios gives a body it cannot parse.
 */
export function invalidJsonError(response: AxiosResponse<unknown>): AxiosError<unknown> {
  return new AxiosError<unknown>(
    invalidJsonMessage(response.status),
    AxiosError.ERR_BAD_RESPONSE,
    response.config,
    undefined,
    { ...response, data: undefined },
  );
}

function invalidJsonMessage(status: number): string {
  return (
    `The answer with HTTP status ${status} is not valid JSON. Check the apiUrl and pdp ` +
    'addresses, and that no proxy replaces or cuts off the answer.'
  );
}

/**
 * Accepts only actual HTTP status values for errors and structured request logs.
 *
 * @param value - Untrusted status supplied by a response or caller adapter.
 * @returns The integer HTTP status, or undefined for missing or malformed metadata.
 */
export function diagnosticStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

/**
 * Reads HTTP status and transport code without copying arbitrary error properties.
 *
 * @param error - Failed request or detached error cause.
 * @param secrets - Private values to exclude from custom transport codes.
 * @returns Valid HTTP status and bounded code metadata when safely available.
 */
export function diagnosticMetadata(
  error: unknown,
  secrets: SecretContext = [],
): { status?: number; code?: string } {
  if (!(error instanceof Error) && !axios.isAxiosError(error)) return {};
  const record = error as Error & { status?: unknown; code?: unknown };
  const status = diagnosticStatus(
    axios.isAxiosError(error) ? (error.response?.status ?? error.status) : record.status,
  );
  const { code } = record;
  return {
    ...(status === undefined ? {} : { status }),
    ...(typeof code === 'string' &&
    TRANSPORT_CODE.test(code) &&
    (TRANSPORT_CODES.has(code) || TLS_CODE.test(code) || diagnosticText(code, secrets) === code)
      ? { code }
      : {}),
  };
}

function isSystemError(error: unknown): boolean {
  return error instanceof Error && typeof (error as { syscall?: unknown }).syscall === 'string';
}

/**
 * Whether an Axios error carries Node's own description of a failed system call, such as
 * `connect ECONNREFUSED 127.0.0.1:7766`. Axios keeps the Node error as the cause, and a host with
 * IPv4 and IPv6 addresses, such as `localhost`, fails with an AggregateError of them. An AxiosError
 * a caller adapter, interceptor or mock throws has no such cause, and its message is its own.
 */
function isSystemCallFailure(error: AxiosError<unknown>): boolean {
  const cause: unknown = error.cause;
  if (!(cause instanceof AggregateError)) return isSystemError(cause);
  const errors: unknown = cause.errors;
  return Array.isArray(errors) && errors.length > 0 && errors.every((item) => isSystemError(item));
}

/** The text of a response body: a string, a list of them, or its message, detail or msg field. */
function bodyMessage(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (Array.isArray(value)) {
    const messages = value.map((item) => bodyMessage(item)).filter(Boolean);
    return messages.join('; ') || undefined;
  }
  if (value !== null && typeof value === 'object') {
    const fields = value as Record<string, unknown>;
    return (
      bodyMessage(fields['message']) ?? bodyMessage(fields['detail']) ?? bodyMessage(fields['msg'])
    );
  }
  return undefined;
}

/**
 * Selects the message/detail/text description of a failure, or its HTTP status.
 *
 * @param error - Axios error, other Error, string rejection or unknown failure.
 * @param secrets - Known credentials and private values to redact.
 * @returns A bounded description of an Error or an Axios response, or undefined when the failure
 *   has none that is safe to show, such as a string rejection.
 */
function failureDescription(error: unknown, secrets: SecretContext): string | undefined {
  if (axios.isAxiosError<unknown>(error)) {
    const description = bodyMessage(diagnosticBody(error.response?.data, secrets));
    if (description && description !== REDACTED) return diagnosticText(description, secrets);
    const { status } = diagnosticMetadata(error, secrets);
    if (status !== undefined) {
      // Axios gives an answer that stopped part way the same code, also without a body.
      const invalidJson = invalidJsonMessage(status);
      if (error.message === invalidJson) return invalidJson;
      return `Permit API request failed with HTTP ${status}.`;
    }
  }
  if (error instanceof Error && typeof error.message === 'string' && error.message.trim()) {
    // Node describes a failed system call by address, port and call, not by request data.
    const privacy =
      axios.isAxiosError<unknown>(error) &&
      error.response === undefined &&
      isSystemCallFailure(error)
        ? withoutShortValues(secrets)
        : secrets;
    const description = diagnosticText(error.message, privacy);
    if (description !== REDACTED) return description;
  }
  return undefined;
}

/**
 * Selects message/detail/text diagnostics with an actionable fallback for missing bodies.
 *
 * @param error - Axios error, other Error, string rejection or unknown failure.
 * @param secrets - Known credentials and private values to redact.
 * @returns A bounded failure description, HTTP status fallback or configuration guidance.
 */
export function diagnosticMessage(error: unknown, secrets: SecretContext = []): string {
  const description = failureDescription(error, secrets);
  if (description !== undefined) return description;
  const { code } = diagnosticMetadata(error, secrets);
  return code === undefined
    ? 'Permit request failed without an error description; check connectivity and configuration.'
    : `Permit request failed with transport code ${code}; check connectivity and configuration.`;
}

/**
 * Describes a failure in a phrase another message embeds next to its own guidance.
 *
 * @param error - Axios error, other Error, string rejection or unknown failure.
 * @param secrets - Known credentials and private values to redact.
 * @returns The description {@link diagnosticMessage} gives; when that is withheld,
 *   `transport code <code>` or `no error description` instead of a guidance sentence.
 */
export function diagnosticSummary(error: unknown, secrets: SecretContext = []): string {
  const description = failureDescription(error, secrets);
  if (description !== undefined) return description;
  const { code } = diagnosticMetadata(error, secrets);
  return code === undefined ? 'no error description' : `transport code ${code}`;
}

/**
 * Makes a detached Error cause containing a safe message, status and transport code.
 *
 * @param error - Original failure, whose cause, stack and custom properties are never retained.
 * @param secrets - Additional known credentials and private values.
 * @returns A safe Error with bounded SDK stack frames and useful metadata.
 */
export function diagnosticCause(error: unknown, secrets: SecretContext = []): Error {
  const privacy = diagnosticErrorSecrets(error, secrets);
  const cause = new Error(diagnosticMessage(error, privacy));
  cause.name = axios.isAxiosError(error) ? 'AxiosError' : 'Error';
  if (cause.stack !== undefined) cause.stack = cause.stack.split('\n').slice(0, 5).join('\n');
  return Object.assign(cause, diagnosticMetadata(error, privacy));
}

/**
 * Collects the credentials request headers hold: every value, with and without a Bearer or Basic
 * scheme, except those of the allowlisted protocol and SDK headers. An object value is a group of
 * headers read by name, as Axios keeps default headers under `common` and each method.
 *
 * @param headers - Request headers, or an Axios instance's default headers.
 * @returns Credentials, and whether every header could be read without invoking a getter.
 */
export function diagnosticHeaderSecrets(headers: unknown): CollectedSecrets {
  let result: CollectedSecrets = { values: [], tokens: [], complete: true };
  function visit(group: object, nested: boolean): void {
    for (const name of Object.keys(group)) {
      const descriptor = Object.getOwnPropertyDescriptor(group, name);
      if (!descriptor || !('value' in descriptor)) {
        result = incompleteSecrets();
        return;
      }
      const value: unknown = descriptor.value;
      if (!nested && value !== null && typeof value === 'object' && !Array.isArray(value)) {
        visit(value, true);
      } else if (!REQUEST_HEADERS.has(name.toLowerCase())) {
        result = mergeDiagnosticSecrets(result, diagnosticSecrets(value, 'credential'));
        if (typeof value === 'string') {
          const credential = value.replace(/^(Bearer|Basic)\s+/iu, '');
          result = mergeDiagnosticSecrets(result, diagnosticSecrets(credential, 'credential'));
        }
      }
      if (!result.complete) return;
    }
  }
  if (headers !== null && typeof headers === 'object') visit(headers, false);
  return result;
}

/**
 * Collects the credentials a request config or an Axios instance's defaults carry: header values,
 * as {@link diagnosticHeaderSecrets} reads them, Basic auth and proxy auth. Each is removed
 * wherever it occurs, at any length. Proxy host and port are addresses, not credentials.
 *
 * @param config - A request config, or an Axios instance's defaults.
 * @returns Credentials, and whether every value could be read without invoking a getter.
 */
export function diagnosticCredentialSecrets(
  config: (Pick<AxiosRequestConfig, 'auth' | 'proxy'> & { headers?: unknown }) | undefined,
): CollectedSecrets {
  const proxyAuth = config?.proxy ? config.proxy.auth : undefined;
  return mergeDiagnosticSecrets(
    diagnosticHeaderSecrets(config?.headers),
    diagnosticSecrets([config?.auth, proxyAuth], 'credential'),
  );
}

/** Lists URLSearchParams values, which Object.keys does not find; other params are unchanged. */
function queryValues(params: unknown): unknown {
  return params instanceof URLSearchParams ? [...params.values()] : params;
}

/**
 * Collects the credentials a supplied Axios instance adds to every request: those
 * {@link diagnosticCredentialSecrets} reads, and its default query parameters, such as an
 * `api_key`. Every default parameter counts, whatever its name. A request's own parameters are
 * ordinary request values, as {@link diagnosticRequestSecrets} collects them.
 *
 * @param defaults - A supplied Axios instance's defaults.
 * @returns Credentials, and whether every value could be read without invoking a getter.
 */
export function diagnosticCallerSecrets(
  defaults: Pick<AxiosRequestConfig, 'auth' | 'proxy'> & { headers?: unknown; params?: unknown },
): CollectedSecrets {
  return mergeDiagnosticSecrets(
    diagnosticCredentialSecrets(defaults),
    diagnosticSecrets(queryValues(defaults.params), 'credential'),
  );
}

/**
 * Collects secrets from omitted request/response values, headers and URL credentials. Basic and
 * proxy auth, URL user information and request headers other than the allowlisted protocol and SDK
 * headers are credentials, removed wherever they occur at any length.
 *
 * @param error - Request/response metadata to inspect without mutation.
 * @param secrets - Additional credentials, including the SDK token and caller default
 *   credentials.
 * @returns Private values and a flag that causes redaction when collection exceeds its limits.
 */
export function diagnosticRequestSecrets(
  error: Pick<AxiosError<unknown>, 'config' | 'response'>,
  secrets: SecretContext = [],
): CollectedSecrets {
  const recorded = mergeDiagnosticSecrets(secrets, failurePrivacy.get(error) ?? []);
  const known = headerSecrets(error.response?.headers, requestSecrets(error.config, recorded));
  const privacy = omittedResponseSecrets(error.response?.data, known);
  failurePrivacy.set(error, privacy);
  return privacy;
}

/** Adds the values of the response headers that diagnostics omit, except a published one. */
function headerSecrets(
  headers: unknown,
  secrets: CollectedSecrets,
  published?: unknown,
): CollectedSecrets {
  let result = secrets;
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (RESPONSE_HEADERS.has(name.toLowerCase()) || value === published) continue;
    result = mergeDiagnosticSecrets(result, diagnosticSecrets(value, 'response'));
  }
  return result;
}

/** Adds the values a request holds: its body, parameters, credentials and URLs. */
function requestSecrets(
  config: InternalAxiosRequestConfig | undefined,
  secrets: CollectedSecrets,
): CollectedSecrets {
  let result = secrets;
  function collect(value: unknown, source: SecretSource = 'request'): void {
    result = mergeDiagnosticSecrets(result, diagnosticSecrets(value, source));
  }
  // A serialized body is collected by the values it holds, not also as one text: descriptions
  // echo its fields, and its whole text would spend the privacy budget on a value never echoed.
  collect(typeof config?.data === 'string' ? parsedJson(config.data) : config?.data);
  collect(queryValues(config?.params));
  result = mergeDiagnosticSecrets(result, diagnosticCredentialSecrets(config));
  for (const address of [config?.url, config?.baseURL]) {
    if (!address) continue;
    let url: URL;
    try {
      url = parseRequestUrl(address);
    } catch {
      // Malformed URLs are omitted in diagnosticUrl; keep the original value out of text too.
      collect(address, 'credential');
      continue;
    }
    for (const part of [url.username, url.password]) {
      try {
        collect(decodeURIComponent(part), 'credential');
      } catch {
        // A malformed escape cannot be decoded, so the part is private as written, and so is the
        // URL that holds it.
        collect(part, 'credential');
        collect(address, 'credential');
      }
    }
    for (const value of url.searchParams.values()) collect(value);
    collect(url.hash.slice(1));
  }
  return result;
}

/**
 * Makes an Axios snapshot without request bodies, sockets, hooks or the original cause/stack.
 *
 * @param error - Original Axios failure. The caller's error is never mutated.
 * @param secrets - Additional known credentials, including the SDK token.
 * @returns A detached Axios error with bounded request, response and failure diagnostics.
 */
export function diagnosticAxiosError(
  error: AxiosError<unknown>,
  secrets: SecretContext = [],
): AxiosError<unknown> {
  const { config } = error;
  const privateValues = diagnosticRequestSecrets(error, secrets);
  const headers = new AxiosHeaders();
  for (const [name, value] of Object.entries(config?.headers ?? {}).slice(0, 32)) {
    headers.set(
      diagnosticText(name, privateValues),
      REQUEST_HEADERS.has(name.toLowerCase())
        ? diagnosticText(String(value), privateValues)
        : REDACTED,
    );
  }
  const safeConfig: InternalAxiosRequestConfig = {
    headers,
    ...(config?.method !== undefined && { method: diagnosticText(config.method, privateValues) }),
    ...(config?.url !== undefined && { url: diagnosticUrl(config.url, privateValues) }),
    // The base URL is configuration, such as the PDP address, not request data.
    ...(config?.baseURL !== undefined && {
      baseURL: diagnosticUrl(config.baseURL, withoutShortValues(privateValues)),
    }),
    ...(config?.timeout !== undefined &&
      Number.isFinite(config.timeout) && { timeout: config.timeout }),
  };
  const metadata = diagnosticMetadata(error, privateValues);
  const snapshot = new AxiosError(
    diagnosticMessage(error, privateValues),
    metadata.code,
    safeConfig,
  );
  if (snapshot.stack !== undefined) {
    snapshot.stack = snapshot.stack.split('\n').slice(0, 5).join('\n');
  }
  if (error.response && metadata.status !== undefined) {
    const responseHeaders = new AxiosHeaders();
    // A hand-built AxiosError (an interceptor or a mock) may have a response without headers.
    for (const [name, value] of Object.entries(error.response.headers ?? {}).slice(0, 32)) {
      if (RESPONSE_HEADERS.has(name.toLowerCase())) {
        // They describe the answer, so a page size of 100 is no reason to hide `retry-after: 100`.
        responseHeaders.set(name, diagnosticText(String(value), withoutShortValues(privateValues)));
      } else {
        responseHeaders.set(diagnosticText(name, privateValues), REDACTED);
      }
    }
    snapshot.response = {
      status: metadata.status,
      statusText: '',
      headers: responseHeaders,
      data: diagnosticBody(error.response.data, privateValues),
      config: safeConfig,
    };
  }
  if (metadata.status !== undefined) snapshot.status = metadata.status;
  return snapshot;
}

/**
 * Makes the snapshot of a failed REST call, which {@link diagnosticErrorDetails} has details for.
 *
 * @param error - Original Axios failure, or a snapshot that has details already.
 * @param secrets - Additional known credentials, including the SDK token.
 * @returns What {@link diagnosticAxiosError} makes of the failure.
 */
export function diagnosticApiError(
  error: AxiosError<unknown>,
  secrets: SecretContext = [],
): AxiosError<unknown> {
  const details = errorDetails.get(error) ?? readErrorDetails(error, secrets);
  const snapshot = diagnosticAxiosError(error, secrets);
  errorDetails.set(snapshot, details);
  return snapshot;
}
