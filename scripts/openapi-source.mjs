import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

// These keywords hold application values, not schemas.
const VALUE_KEYWORDS = new Set(['example', 'examples', 'default', 'enum', 'const']);
// These keywords map names to schemas, so a name in them is never a keyword.
const NAMED_SCHEMAS = new Set(['properties', 'patternProperties', '$defs', 'schemas']);

function requireShape(actual, expected, location) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(
      `OpenAPI correction at ${location} is stale; review the source before updating it.`,
    );
  }
}

/**
 * Rewrites three valid schema forms that the pinned generator cannot express, keeping the values
 * that each one documents. Without a rewrite, the generated type or request is wrong.
 *
 * @param node - Schema, parameter or containing document node, changed in place.
 * @param pointer - JSON pointer of the node, for errors.
 * @throws If a dictionary has more than one key pattern, since only one value type can be kept.
 */
function adaptToGenerator(node, pointer) {
  if (!node || typeof node !== 'object') return;
  // Without additionalProperties the generator ignores the pattern and emits a plain `object`.
  if (node.patternProperties && node.additionalProperties === undefined) {
    const values = Object.values(node.patternProperties);
    if (values.length !== 1) {
      throw new Error(`Dictionary at ${pointer} needs exactly one key pattern; review the source.`);
    }
    node.additionalProperties = structuredClone(values[0]);
  }
  // An unconstrained branch accepts everything, but next to null the generator emits `null`.
  if (Array.isArray(node.anyOf) && node.anyOf.some((branch) => Object.keys(branch).length === 0)) {
    delete node.anyOf;
  }
  // For a union of UUID and string, the generator sends the query one character at a time.
  if (
    node.in === 'query' &&
    node.schema?.anyOf?.some((branch) => isDeepStrictEqual(branch, { type: 'string' }))
  ) {
    node.schema.anyOf = node.schema.anyOf.filter(
      (branch) => !isDeepStrictEqual(branch, { type: 'string', format: 'uuid' }),
    );
  }
  for (const [key, child] of Object.entries(node)) {
    if (VALUE_KEYWORDS.has(key)) continue;
    if (NAMED_SCHEMAS.has(key)) {
      for (const [name, schema] of Object.entries(child)) {
        adaptToGenerator(schema, `${pointer}/${key}/${name}`);
      }
    } else adaptToGenerator(child, `${pointer}/${key}`);
  }
}

// The package root exports these models, so each name must be clear without the document.
// The generator names a model after its schema key.
const MODEL_NAMES = new Map([
  ['Engine', 'AuditLogEngine'],
  ['ErrorCode', 'ApiErrorCode'],
  ['Methods', 'MappingRuleHttpMethod'],
  ['Permission', 'OrgMemberGrant'],
  [
    'permit_backend__schemas__schema_derived_role_rule__DerivationSettings',
    'RoleDerivationSettings',
  ],
]);
// The generator names the model of an inline union after the union's title.
const UNION_TITLES = [
  ['DetailedAuditLogModel', 'raw_data', 'Raw Data', 'AuditLogRawData'],
  ...['ProxyConfigCreate', 'ProxyConfigRead', 'ProxyConfigUpdate'].map((model) => [
    model,
    'secret',
    'Secret',
    'ProxyConfigSecret',
  ]),
];
const SCHEMA_REF = '#/components/schemas/';

function renameReferences(node) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.$ref === 'string' && node.$ref.startsWith(SCHEMA_REF)) {
    const name = node.$ref.slice(SCHEMA_REF.length);
    node.$ref = SCHEMA_REF + (MODEL_NAMES.get(name) ?? name);
  }
  for (const [key, child] of Object.entries(node)) {
    if (VALUE_KEYWORDS.has(key)) continue;
    if (NAMED_SCHEMAS.has(key)) {
      for (const schema of Object.values(child)) renameReferences(schema);
    } else renameReferences(child);
  }
}

/**
 * Gives seven models the names that the package root exports.
 *
 * @param spec - Complete OpenAPI document, changed in place.
 * @throws If the document no longer has an old name, or already uses a new one.
 */
function renameModels(spec) {
  const { schemas } = spec.components;
  for (const [name, replacement] of MODEL_NAMES) {
    requireShape(Object.hasOwn(schemas, name), true, `/components/schemas/${name}`);
    requireShape(Object.hasOwn(schemas, replacement), false, `/components/schemas/${replacement}`);
  }
  spec.components.schemas = Object.fromEntries(
    Object.entries(schemas).map(([name, schema]) => [MODEL_NAMES.get(name) ?? name, schema]),
  );
  renameReferences(spec);
  for (const [model, property, title, replacement] of UNION_TITLES) {
    const union = schemas[model]?.properties?.[property];
    requireShape(union?.title, title, `/components/schemas/${model}/${property}/title`);
    requireShape(Object.hasOwn(schemas, replacement), false, `/components/schemas/${replacement}`);
    union.title = replacement;
  }
}

/**
 * Rejects unresolved references and invalid JSON Schema primitive names before generation.
 *
 * @param spec - Complete OpenAPI document, including reviewed supplemental operations.
 * @throws If a schema reference or primitive type cannot be resolved.
 */
export function validateSource(spec) {
  const types = new Set(['array', 'boolean', 'integer', 'null', 'number', 'object', 'string']);
  function schema(value, pointer) {
    if (!value || typeof value !== 'object') return;
    for (const type of value.type === undefined ? [] : [value.type].flat()) {
      if (!types.has(type)) throw new Error(`Invalid schema type ${type} at ${pointer}/type.`);
    }
    for (const [key, child] of Object.entries(value)) {
      if (VALUE_KEYWORDS.has(key)) continue;
      if (NAMED_SCHEMAS.has(key)) {
        for (const [name, property] of Object.entries(child)) {
          schema(property, `${pointer}/${key}/${name}`);
        }
      } else if (Array.isArray(child)) {
        child.forEach((entry, index) => schema(entry, `${pointer}/${key}/${index}`));
      } else if (typeof child === 'object') schema(child, `${pointer}/${key}`);
    }
  }
  function visit(value, pointer) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.$ref === 'string') {
      const ref = value.$ref;
      const target = ref.startsWith('#/')
        ? ref
            .slice(2)
            .split('/')
            .reduce((node, key) => node?.[key.replaceAll('~1', '/').replaceAll('~0', '~')], spec)
        : undefined;
      if (target === undefined) {
        throw new Error(`Unresolved schema reference ${ref} at ${pointer}.`);
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (VALUE_KEYWORDS.has(key)) continue;
      if (key === 'schema') schema(child, `${pointer}/${key}`);
      visit(child, `${pointer}/${key}`);
    }
  }
  for (const [name, value] of Object.entries(spec.components?.schemas ?? {})) {
    schema(value, `/components/schemas/${name}`);
  }
  visit(spec, '');
}

/**
 * Applies the documented corrections and generator adaptations to the reviewed backend schema.
 *
 * @param source - Unmodified public snapshot or the historical generator regression fixture.
 * @param supplement - Existing Elements login operation and its original request/response schemas.
 * @returns A separate OpenAPI 3.1 document suitable for validated generation.
 */
export function prepareOpenApi(source, supplement) {
  if (source.openapi !== '3.1.0') throw new Error('The OpenAPI source must declare 3.1.0.');
  const spec = structuredClone(source);
  const duplicates = spec.tags.filter((tag) => tag.name === 'Bulk Operations');
  requireShape(
    duplicates,
    [
      { name: 'Bulk Operations', description: 'None' },
      { name: 'Bulk Operations', description: 'None' },
    ],
    '/tags:Bulk Operations',
  );
  spec.tags.splice(
    spec.tags.findLastIndex((tag) => tag.name === 'Bulk Operations'),
    1,
  );
  if (new Set(spec.tags.map((tag) => tag.name)).size !== spec.tags.length) {
    throw new Error('Unexpected duplicate OpenAPI tag; repair the source document.');
  }

  requireShape(
    spec.components.schemas.MonthlyUsage?.properties?.monthly_tenants,
    {
      items: { type: 'string', format: 'uuid' },
      type: 'array',
      uniqueItems: true,
      title: 'Monthly Tenants',
      default: [],
    },
    '/components/schemas/MonthlyUsage/properties/monthly_tenants',
  );

  const groupDescription =
    'Either the unique id of the resource instance that that the group belongs to, or the ' +
    'URL-friendly key of the <resource_key:resource_instance_key> (i.e: file:my_file)';
  for (const [model, property, original, replacement] of [
    [
      'data_generator_lib__schemas__schema_opal_data__DerivationSettings',
      'superseded_by_direct_role',
      'If True, the derived role is superseded by a direct role.meaning role derivation is ' +
        'not considered if the user has a direct role.',
      'If True, the derived role is superseded by a direct role.\n' +
        'Meaning role derivation is not considered if the user has a direct role.',
    ],
    [
      'ElementsUserInviteApprove',
      'email',
      'The email of the user that being invited',
      'The email of the user that is being invited',
    ],
    [
      'GroupAssignment',
      'group_instance_key',
      groupDescription,
      'Either the unique id of the group, or its resource instance key alone,\n' +
        'such as `support`, not `team:support`.',
    ],
    ...['GroupCreate', 'GroupReadSchema'].map((groupModel) => [
      groupModel,
      'group_instance_key',
      groupDescription,
      'Either the unique id of the resource instance that the group belongs to, or the\n' +
        'URL-friendly key of the <resource_key:resource_instance_key> (i.e: file:my_file)',
    ]),
    [
      'PaginatedResult_RelationshipTupleDetailedRead_',
      'data',
      'List of Relationship Tuple Detaileds',
      'List of Detailed Relationship Tuples',
    ],
    [
      'PaginatedResult_ResourceInstanceDetailedRead_',
      'data',
      'List of Resource Instance Detaileds',
      'List of Detailed Resource Instances',
    ],
    [
      'RelationBlockRead',
      'resource_id',
      'Unique id of the relation',
      'Unique id of the related resource',
    ],
    [
      'TenantBlockRead',
      'attributes',
      'Arbitraty tenant attributes that will be used to enforce attribute-based ' +
        'access control policies.',
      'Arbitrary tenant attributes that will be used to enforce\n' +
        'attribute-based access control policies.',
    ],
  ]) {
    const field = spec.components.schemas[model]?.properties?.[property];
    requireShape(
      field?.description,
      original,
      `/components/schemas/${model}/${property}/description`,
    );
    field.description = replacement;
  }

  // The backend excludes these fields from every response, so a typed read is always undefined.
  for (const [model, property] of [
    ['AuditLogModel', 'raw_data'],
    ['AuditLogModel', 'created_at'],
    ['DetailedAuditLogModel', 'created_at'],
    ['PDPConfigRead', 'opal_server_access_token'],
    ['RelationBlockRead', 'relation_name'],
  ]) {
    const properties = spec.components.schemas[model]?.properties;
    requireShape(
      properties?.[property]?.hidden_from_schema,
      true,
      `/components/schemas/${model}/${property}/hidden_from_schema`,
    );
    delete properties[property];
  }

  if (supplement) {
    for (const [path, operation] of Object.entries(supplement.paths)) {
      if (spec.paths[path]) {
        throw new Error(`Supplemental route ${path} is now published; remove the stale exception.`);
      }
      spec.paths[path] = structuredClone(operation);
    }
    for (const [name, model] of Object.entries(supplement.schemas)) {
      if (spec.components.schemas[name]) requireShape(spec.components.schemas[name], model, name);
      spec.components.schemas[name] = structuredClone(model);
    }
  }
  renameModels(spec);
  adaptToGenerator(spec, '');
  validateSource(spec);
  return spec;
}

/** Loads the exact reviewed bytes so refreshing the live API is always an explicit change. */
export function loadReviewedOpenApi(root) {
  const provenance = JSON.parse(readFileSync(join(root, 'openapi/provenance.json'), 'utf8'));
  const bytes = readFileSync(join(root, 'openapi/permit-api.json'));
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== provenance.sha256) {
    throw new Error('OpenAPI snapshot hash changed; review and record its provenance.');
  }
  const source = JSON.parse(bytes);
  const operations = Object.values(source.paths)
    .flatMap((path) => Object.values(path))
    .filter((operation) => operation.operationId);
  requireShape(
    {
      paths: Object.keys(source.paths).length,
      operations: operations.length,
      schemas: Object.keys(source.components.schemas).length,
    },
    provenance.counts,
    'snapshot inventory',
  );
  const supplementBytes = readFileSync(join(root, 'openapi/elements-login.json'));
  if (
    createHash('sha256').update(supplementBytes).digest('hex') !== provenance.elementsLogin.sha256
  ) {
    throw new Error('Elements login supplement changed; review and record its provenance.');
  }
  const supplement = JSON.parse(supplementBytes);
  return prepareOpenApi(source, supplement);
}
