import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import ts from '@permitio/compiler-tools';
import { expect, onTestFinished, test } from 'vitest';

import { loadReviewedOpenApi, prepareOpenApi, validateSource } from '#scripts/openapi-source.mjs';

const root = resolve(import.meta.dirname, '..');
const source = JSON.parse(readFileSync(resolve(root, 'openapi/permit-api.json'), 'utf8'));
const supplement = JSON.parse(readFileSync(resolve(root, 'openapi/elements-login.json'), 'utf8'));

test('preserves the reviewed source and prepares only the documented corrections', () => {
  const original = structuredClone(source);
  const prepared = loadReviewedOpenApi(root);
  expect(source).toEqual(original);
  expect(prepared.openapi).toBe('3.1.0');
  expect(Object.keys(prepared.paths)).toHaveLength(165);
  expect(Object.keys(prepared.components.schemas)).toHaveLength(335);
  expect(prepared.tags.filter((tag) => tag.name === 'Bulk Operations')).toHaveLength(1);
  expect(prepared.paths['/v2/auth/elements_login_as']).toEqual(
    supplement.paths['/v2/auth/elements_login_as'],
  );
});

for (const [name, mutate, pattern] of [
  [
    'schema version',
    (changed) => {
      changed.openapi = '3.0.3';
    },
    /3.1.0/u,
  ],
  [
    'corrected upstream tag',
    (changed) => {
      changed.tags.splice(19, 1);
    },
    /stale/u,
  ],
  [
    'unrelated duplicated tag',
    (changed) => {
      changed.tags.push(changed.tags[0]);
    },
    /Unexpected duplicate/u,
  ],
  [
    'new published Elements login',
    (changed) => {
      changed.paths['/v2/auth/elements_login_as'] = supplement.paths['/v2/auth/elements_login_as'];
    },
    /now published/u,
  ],
  [
    'unresolved reference',
    (changed) => {
      changed.components.schemas.RoleRead.properties.name = {
        $ref: '#/components/schemas/Missing',
      };
    },
    /Unresolved.*Missing/u,
  ],
  [
    'invalid primitive',
    (changed) => {
      changed.components.schemas.RoleRead.properties.name.type = 'NamedString';
    },
    /Invalid schema type NamedString/u,
  ],
]) {
  test(`fails closed for ${name}`, () => {
    const changed = structuredClone(source);
    mutate(changed);
    expect(() => prepareOpenApi(changed, supplement)).toThrow(pattern);
  });
}

test('does not interpret application example values as schema keywords', () => {
  expect(() =>
    validateSource({
      components: {
        schemas: {
          Sample: {
            type: 'object',
            example: { type: 'custom-value', $ref: 'application-data' },
          },
        },
      },
    }),
  ).not.toThrow();
});

for (const [file, mutate, pattern] of [
  [
    'permit-api.json',
    (changed) => {
      changed.info.title = 'unreviewed';
    },
    /snapshot hash changed/u,
  ],
  [
    'elements-login.json',
    (changed) => {
      changed.paths = {};
    },
    /supplement changed/u,
  ],
  [
    'provenance.json',
    (changed) => {
      changed.counts.operations = 0;
    },
    /inventory.*stale/u,
  ],
]) {
  test(`rejects unreviewed ${file} changes before generating files`, () => {
    const path = mkdtempSync(join(tmpdir(), 'permit-source-hash-'));
    onTestFinished(() => rmSync(path, { recursive: true, force: true }));
    mkdirSync(join(path, 'openapi'));
    for (const name of ['permit-api.json', 'elements-login.json', 'provenance.json']) {
      cpSync(join(root, 'openapi', name), join(path, 'openapi', name));
    }
    const changed = JSON.parse(readFileSync(join(path, 'openapi', file), 'utf8'));
    mutate(changed);
    writeFileSync(join(path, 'openapi', file), JSON.stringify(changed));
    expect(() => loadReviewedOpenApi(path)).toThrow(pattern);
  });
}

const reviewedDescriptions = [
  [
    'data_generator_lib__schemas__schema_opal_data__DerivationSettings',
    'superseded_by_direct_role',
    'If True, the derived role is superseded by a direct role.\n' +
      'Meaning role derivation is not considered if the user has a direct role.',
  ],
  ['ElementsUserInviteApprove', 'email', 'The email of the user that is being invited'],
  [
    'GroupAssignment',
    'group_instance_key',
    'Either the unique id of the group, or its resource instance key alone,\n' +
      'such as `support`, not `team:support`.',
  ],
  ...['GroupCreate', 'GroupReadSchema'].map((model) => [
    model,
    'group_instance_key',
    'Either the unique id of the resource instance that the group belongs to, or the\n' +
      'URL-friendly key of the <resource_key:resource_instance_key> (i.e: file:my_file)',
  ]),
  [
    'PaginatedResult_RelationshipTupleDetailedRead_',
    'data',
    'List of Detailed Relationship Tuples',
  ],
  ['PaginatedResult_ResourceInstanceDetailedRead_', 'data', 'List of Detailed Resource Instances'],
  ['RelationBlockRead', 'resource_id', 'Unique id of the related resource'],
  [
    'TenantBlockRead',
    'attributes',
    'Arbitrary tenant attributes that will be used to enforce\n' +
      'attribute-based access control policies.',
  ],
];

const excludedFields = [
  ['AuditLogModel', 'raw_data'],
  ['AuditLogModel', 'created_at'],
  ['DetailedAuditLogModel', 'created_at'],
  ['PDPConfigRead', 'opal_server_access_token'],
  ['RelationBlockRead', 'relation_name'],
];

test.each(excludedFields)('removes %s.%s, which the API never sends', (model, property) => {
  expect(source.components.schemas[model].properties).toHaveProperty(property);
  const { schemas } = prepareOpenApi(source, supplement).components;
  expect(schemas[model].properties).not.toHaveProperty(property);
});

test.each(excludedFields)('rejects %s.%s once the API may send it', (model, property) => {
  const changed = structuredClone(source);
  delete changed.components.schemas[model].properties[property].hidden_from_schema;
  expect(() => prepareOpenApi(changed, supplement)).toThrow(
    `/components/schemas/${model}/${property}/hidden_from_schema is stale`,
  );
});

const modelNames = [
  ['Engine', 'AuditLogEngine'],
  ['ErrorCode', 'ApiErrorCode'],
  ['Methods', 'MappingRuleHttpMethod'],
  ['Permission', 'OrgMemberGrant'],
  [
    'permit_backend__schemas__schema_derived_role_rule__DerivationSettings',
    'RoleDerivationSettings',
  ],
];
const unionTitles = [
  ['DetailedAuditLogModel', 'raw_data', 'AuditLogRawData'],
  ['ProxyConfigCreate', 'secret', 'ProxyConfigSecret'],
  ['ProxyConfigRead', 'secret', 'ProxyConfigSecret'],
  ['ProxyConfigUpdate', 'secret', 'ProxyConfigSecret'],
];

const referenceCount = (document, schema) =>
  JSON.stringify(document).split(`"#/components/schemas/${schema}"`).length - 1;

test.each(modelNames)('renames the schema %s to %s with its references', (name, replacement) => {
  const prepared = prepareOpenApi(source, supplement);
  expect(prepared.components.schemas).not.toHaveProperty(name);
  expect(prepared.components.schemas[replacement]).toEqual(source.components.schemas[name]);
  expect(referenceCount(source, name)).toBeGreaterThan(0);
  expect(referenceCount(prepared, replacement)).toBe(referenceCount(source, name));
  expect(referenceCount(prepared, name)).toBe(0);
});

test.each(modelNames)('rejects a source without %s or with its own %s', (name, replacement) => {
  const removed = structuredClone(source);
  delete removed.components.schemas[name];
  expect(() => prepareOpenApi(removed, supplement)).toThrow(`/schemas/${name} is stale`);
  const taken = structuredClone(source);
  taken.components.schemas[replacement] = { type: 'string' };
  expect(() => prepareOpenApi(taken, supplement)).toThrow(`/schemas/${replacement} is stale`);
});

test.each(unionTitles)('names the union %s.%s %s', (model, property, replacement) => {
  const original = source.components.schemas[model].properties[property];
  const { schemas } = prepareOpenApi(source, supplement).components;
  expect(schemas[model].properties[property]).toEqual({ ...original, title: replacement });
  const retitled = structuredClone(source);
  retitled.components.schemas[model].properties[property].title = 'Changed upstream';
  expect(() => prepareOpenApi(retitled, supplement)).toThrow(`${property}/title is stale`);
  const taken = structuredClone(source);
  taken.components.schemas[replacement] = { type: 'string' };
  expect(() => prepareOpenApi(taken, supplement)).toThrow(`/schemas/${replacement} is stale`);
});

test('renames references below a property that shares its name with a value keyword', () => {
  const changed = structuredClone(source);
  changed.components.schemas.RoleRead.properties.default = { $ref: '#/components/schemas/Engine' };
  changed.components.schemas.RoleRead.example = { $ref: '#/components/schemas/Engine' };
  const { RoleRead } = prepareOpenApi(changed, supplement).components.schemas;
  expect(RoleRead.properties.default).toEqual({ $ref: '#/components/schemas/AuditLogEngine' });
  expect(RoleRead.example).toEqual({ $ref: '#/components/schemas/Engine' });
});

test('preserves unique UUID arrays while correcting exactly nine descriptions', () => {
  const original = structuredClone(source);
  const prepared = prepareOpenApi(source, supplement);
  expect(source).toEqual(original);
  const tenants = prepared.components.schemas.MonthlyUsage.properties.monthly_tenants;
  expect(tenants).toEqual({
    items: { type: 'string', format: 'uuid' },
    type: 'array',
    uniqueItems: true,
    title: 'Monthly Tenants',
    default: [],
  });
  for (const [model, property, expected] of reviewedDescriptions) {
    expect(prepared.components.schemas[model].properties[property].description).toBe(expected);
    const { description } = source.components.schemas[model].properties[property];
    const field = prepared.components.schemas[model].properties[property];
    expect({ ...field, description }).toEqual(
      source.components.schemas[model].properties[property],
    );
  }
});

test.each(reviewedDescriptions)('rejects stale reviewed %s.%s description', (model, property) => {
  const changed = structuredClone(source);
  changed.components.schemas[model].properties[property].description += ' changed upstream';
  expect(() => prepareOpenApi(changed, supplement)).toThrow(/description is stale/u);
});

test('preserves wrapped reviewed descriptions in generated property JSDoc', () => {
  for (const [model, property, expected] of reviewedDescriptions) {
    if (!expected.includes('\n')) continue;
    const filename =
      model === 'data_generator_lib__schemas__schema_opal_data__DerivationSettings'
        ? 'data-generator-lib-schemas-schema-opal-data-derivation-settings'
        : model.replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`).slice(1);
    const file = join(root, 'src/openapi/types', `${filename}.ts`);
    const parsed = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const declaration = parsed.statements.find(ts.isInterfaceDeclaration);
    const member = declaration?.members.find((node) => node.name?.getText(parsed) === property);
    expect(member).toBeDefined();
    const comments = ts.getJSDocCommentsAndTags(member);
    expect(comments).toHaveLength(1);
    expect(comments[0].comment).toBe(expected);
    for (const line of comments[0].getText(parsed).split('\n')) {
      expect(line.length).toBeLessThanOrEqual(100);
    }
  }
});

test.each([
  ['uniqueItems', false],
  ['default', ['unexpected']],
  ['items', { type: 'string' }],
])('rejects changed monthly_tenants %s before generation', (field, value) => {
  const changed = structuredClone(source);
  changed.components.schemas.MonthlyUsage.properties.monthly_tenants[field] = value;
  expect(() => prepareOpenApi(changed, supplement)).toThrow(/monthly_tenants is stale/u);
});

test.each(['model', 'property'])(
  'rejects a removed corrected description %s with its source location',
  (missing) => {
    const changed = structuredClone(source);
    if (missing === 'model') delete changed.components.schemas.GroupAssignment;
    else delete changed.components.schemas.GroupAssignment.properties.group_instance_key;
    expect(() => prepareOpenApi(changed, supplement)).toThrow(
      /GroupAssignment\/group_instance_key\/description is stale/u,
    );
  },
);

test('rejects a removed monthly usage model with its source location', () => {
  const changed = structuredClone(source);
  delete changed.components.schemas.MonthlyUsage;
  expect(() => prepareOpenApi(changed, supplement)).toThrow(
    /MonthlyUsage.*monthly_tenants is stale/u,
  );
});

const isMap = (value) => value && typeof value === 'object' && !Array.isArray(value);

/** Lists the JSON pointers at which two documents differ, treating arrays as single values. */
function differences(before, after, pointer = '') {
  if (isDeepStrictEqual(before, after)) return [];
  if (!isMap(before) || !isMap(after)) return [pointer];
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) =>
    differences(before[key], after[key], `${pointer}/${key}`),
  );
}

test('changes nothing in the source beyond the documented corrections and adaptations', () => {
  const schemas = '/components/schemas';
  const conditions =
    '/paths//v2/schema/{proj_id}/{env_id}/resources/{resource_id}/roles/{role_id}' +
    '/implicit_grants/conditions/put';
  expect(differences(source, prepareOpenApi(source, supplement)).toSorted()).toEqual(
    [
      '/tags',
      '/paths//v2/auth/elements_login_as',
      `${schemas}/UserLoginRequestInput`,
      `${schemas}/EmbeddedLoginRequestOutput`,
      ...reviewedDescriptions.map(
        ([model, property]) => `${schemas}/${model}/properties/${property}/description`,
      ),
      ...excludedFields.map(([model, property]) => `${schemas}/${model}/properties/${property}`),
      ...modelNames.flat().map((name) => `${schemas}/${name}`),
      ...unionTitles.map(([model, property]) => `${schemas}/${model}/properties/${property}/title`),
      `${schemas}/DummyEngineModel/properties/engine/anyOf`,
      ...[
        'ErrorDetails/properties/error_code',
        'MappingRule/properties/http_method',
        'MappingRuleUpdate/properties/http_method',
        'OrgMemberCreate/properties/permissions/items',
        'OrgMemberReadWithGrants/properties/grants/items',
        'OrgMemberRemovePermissions/properties/permissions/items',
        'DerivedRoleBlockEdit/properties/when',
        'DerivedRoleBlockRead/properties/when',
        'DerivedRoleRuleCreate/properties/when',
        'DerivedRoleRuleDelete/properties/when',
        'DerivedRoleRuleRead/properties/when',
      ].map((field) => `${schemas}/${field}/$ref`),
      `${conditions}/requestBody/content/application/json/schema/$ref`,
      `${conditions}/responses/200/content/application/json/schema/$ref`,
      '/paths//v2/orgs/get/parameters',
      `${schemas}/JSONPatchAction/properties/value/anyOf`,
      `${schemas}/ResourceRead/properties/roles/additionalProperties`,
      ...['ResourceCreate', 'ResourceReplace', 'ResourceUpdate'].flatMap((model) =>
        ['roles', 'relations'].map((field) => `${schemas}/${model}/properties/${field}/anyOf`),
      ),
    ].toSorted(),
  );
});

test('keeps the value type of dictionaries whose keys have a pattern', () => {
  const changed = structuredClone(source);
  // A property may share its name with a keyword that holds values.
  changed.components.schemas.RoleRead.properties.default = {
    type: 'object',
    patternProperties: { '^x-': { type: 'integer' } },
  };
  const { schemas } = prepareOpenApi(changed, supplement).components;
  expect(schemas.RoleRead.properties.default.additionalProperties).toEqual({ type: 'integer' });
  expect(schemas.ResourceRead.properties.roles.additionalProperties).toEqual({
    $ref: '#/components/schemas/ResourceRoleRead',
  });
  for (const model of ['ResourceCreate', 'ResourceReplace', 'ResourceUpdate']) {
    const { roles, relations } = schemas[model].properties;
    expect(roles.anyOf[0].additionalProperties).toEqual({
      $ref: '#/components/schemas/RoleBlockEditable',
    });
    expect(relations.anyOf[0].additionalProperties).toMatchObject({ type: 'string' });
    expect([roles.anyOf[1], relations.anyOf[1]]).toEqual([{ type: 'null' }, { type: 'null' }]);
  }
});

test('refuses a dictionary whose values depend on the key pattern', () => {
  const changed = structuredClone(source);
  changed.components.schemas.ResourceRead.properties.roles.patternProperties['^other$'] = {
    type: 'string',
  };
  expect(() => prepareOpenApi(changed, supplement)).toThrow(
    '/components/schemas/ResourceRead/properties/roles needs exactly one key pattern',
  );
});

test('keeps an unconstrained value unconstrained', () => {
  const { value } = prepareOpenApi(source, supplement).components.schemas.JSONPatchAction
    .properties;
  const { anyOf, ...metadata } = source.components.schemas.JSONPatchAction.properties.value;
  expect(anyOf).toEqual([{}, { type: 'null' }]);
  expect(value).toEqual(metadata);
});

test('reduces string unions to a string in query parameters only', () => {
  const uuid = { type: 'string', format: 'uuid' };
  const changed = structuredClone(source);
  const operation = changed.paths['/v2/orgs'].get;
  operation.parameters.push(
    { name: 'id', in: 'query', schema: uuid },
    { name: 'id', in: 'path', schema: { anyOf: [uuid, { type: 'string' }] } },
  );
  const prepared = prepareOpenApi(changed, supplement);
  const { parameters } = prepared.paths['/v2/orgs'].get;
  expect(parameters.find(({ name }) => name === 'search').schema.anyOf).toEqual([
    { type: 'string' },
    { type: 'null' },
  ]);
  expect(parameters.slice(-2)).toEqual(operation.parameters.slice(-2));
  // The package root exports the ParentId and ResourceId names that these schemas generate.
  for (const field of ['parent_id', 'resource_id']) {
    const property = source.components.schemas.ConditionSetRead.properties[field];
    expect(property.anyOf.some(({ format }) => format === 'uuid')).toBe(true);
    expect(prepared.components.schemas.ConditionSetRead.properties[field]).toEqual(property);
  }
});
