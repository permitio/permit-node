import {
  appendFileSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { parse, stringify } from 'yaml';

import { extractSdk } from '#scripts/api-contracts.mjs';
import {
  compareShapes,
  contractShape,
  coverageReport,
  loadContractSources,
  sdkSnapshot,
  sourceSnapshot,
  specInventory,
} from '#scripts/api-contract-report.mjs';
import { fetchInventory, inspectContracts, main } from '#scripts/check-api-contracts.mjs';

const root = resolve(import.meta.dirname, '..');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const baseline = readJson(join(root, 'api-coverage/baseline.json'));
const decisions = readJson(join(root, 'api-coverage/decisions.json'));
const { sources, provenance } = loadContractSources(root);
baseline.sources = Object.fromEntries(
  Object.entries(sources).map(([name, inventory]) => [name, sourceSnapshot(inventory)]),
);
let sdk;
beforeAll(() => {
  sdk = extractSdk(root);
}, 20_000);
const evidence = () => structuredClone({ sdk, sources, provenance, decisions, baseline });

function temporaryRoot() {
  const path = mkdtempSync(join(tmpdir(), 'permit-contracts-'));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function sourceCopy() {
  const path = temporaryRoot();
  for (const name of ['src', 'tsconfig.build.json', 'package.json']) {
    cpSync(join(root, name), join(path, name), { recursive: true });
  }
  symlinkSync(join(root, 'node_modules'), join(path, 'node_modules'), 'dir');
  return path;
}

/** Adds the reviewed evidence and the workflows that pin the PDP image to a copied root. */
function copyEvidence(copy) {
  for (const folder of ['api-coverage', 'openapi', '.github/workflows']) {
    cpSync(join(root, folder), join(copy, folder), { recursive: true });
  }
}

function replace(path, before, after) {
  const original = readFileSync(path, 'utf8');
  expect(original.includes(before), `Fixture ${path} must contain the mutation target`).toBe(true);
  writeFileSync(path, original.replace(before, after));
}

test('counts complete source denominators while leaving parity and backend gaps visible', () => {
  const report = coverageReport(evidence());
  expect(report.integrity).toBe('PASS');
  expect(report.coverage).toBe('DECISIONS_ACCOUNTED_FOR');
  expect(report.sharedTarget.status).toBe('UNAVAILABLE');
  expect(report.capabilityLimits.futurePdp).toMatchObject({
    status: 'NOT_ADOPTED',
    owner: 'PER-20914',
  });
  expect(report.realBackend.status).toBe('NOT_MEASURED');
  expect(report.operations).toHaveLength(309);
  expect(report.counts.publicHttpMethods).toBe(207);
  expect(report.counts.generatedMethods).toBe(267);
  expect(report.counts.generatedModels).toBe(416);
  expect(report.operations.filter((op) => op.source === 'control-plane')).toHaveLength(264);
  expect(report.operations.filter((op) => op.source === 'pdp-container')).toHaveLength(34);
  expect(report.operations.filter((op) => op.source === 'pdp-cloud')).toHaveLength(11);
  const scope = report.operations.find((op) => op.id === 'get_api_key_scope');
  expect(scope.coverage).toBe('exposed');
  expect(scope.methods.map((method) => method.name)).toEqual(['permit.api.apiKeys.getScope']);
  expect(scope.supporting.some((method) => method.name === 'permit.api.users.list')).toBe(true);
  expect(report.sdkOnly.every((entry) => entry.decision?.reason)).toBe(true);
  expect(report.sdkOnly.some((entry) => entry.target === 'pdp-forwarding')).toBe(true);
  expect(
    sdk.methods
      .find((method) => method.name === 'permit.check')
      .routes.map((route) => route.target)
      .toSorted(),
  ).toEqual(['opa', 'pdp']);
});

test('reports coverage GAPS while an operation decided as add has no public method', () => {
  const changed = evidence();
  changed.decisions.operations['control-plane GET /v2/projects/{proj_id}/repos'].action = 'add';
  expect(coverageReport(changed)).toMatchObject({ integrity: 'PASS', coverage: 'GAPS' });
});

test('exposes both audit reads directly with supporting scope discovery and finite filters', () => {
  const report = coverageReport(evidence());
  const methods = sdk.methods.filter((method) => method.name.startsWith('permit.api.auditLogs.'));
  expect(methods.map((method) => method.name)).toEqual([
    'permit.api.auditLogs.get',
    'permit.api.auditLogs.list',
  ]);
  for (const method of methods) {
    expect(method.factsProxy).toBe(false);
    const operation = report.operations.find((entry) =>
      entry.methods.some((candidate) => candidate.name === method.name),
    );
    expect(operation.source).toBe('control-plane');
    expect(operation.coverage).toBe('exposed');
    expect(operation.decision.owner).toBe('PER-16950');
    expect(operation.decision.action).toBe('add');
    expect(
      method.routes.some((route) => route.supporting && route.path === '/v2/api-key/scope'),
    ).toBe(true);
  }
});

test('exposes six API-key contracts directly while preserving supporting scope discovery', () => {
  const report = coverageReport(evidence());
  const methods = sdk.methods.filter((method) => method.name.startsWith('permit.api.apiKeys.'));
  expect(methods.map((method) => method.name)).toEqual(
    ['create', 'delete', 'get', 'getScope', 'list', 'rotate'].map(
      (method) => `permit.api.apiKeys.${method}`,
    ),
  );
  expect(methods.every((method) => !method.factsProxy && !method.deprecated)).toBe(true);
  for (const method of methods) {
    const primary = method.routes.filter((route) => !route.supporting);
    expect(primary).toHaveLength(1);
    expect(primary[0].generatedMethod).toMatch(/^APIKeysApi\./u);
    const operation = report.operations.find(
      (entry) => entry.method === primary[0].method && entry.path === primary[0].path,
    );
    expect(operation.coverage).toBe('exposed');
    expect(operation.decision).toMatchObject({ action: 'add', owner: 'PER-16949' });
  }
});

test('exposes five direct organization and member operations and excludes the others', () => {
  const report = coverageReport(evidence());
  const methods = sdk.methods.filter((method) =>
    /^permit\.api\.(?:members|organizations)\./u.test(method.name),
  );
  expect(methods.map((method) => method.name)).toEqual([
    'permit.api.members.getAuthenticated',
    'permit.api.members.list',
    'permit.api.organizations.create',
    'permit.api.organizations.get',
    'permit.api.organizations.list',
  ]);
  // One route each: these methods do not look up the API key's scope.
  expect(methods.every((method) => !method.factsProxy && method.routes.length === 1)).toBe(true);
  const operations = report.operations.filter(
    (operation) =>
      operation.source === 'control-plane' &&
      /^\/v2\/(?:members|orgs)(?:\/|$)/u.test(operation.path),
  );
  expect(operations).toHaveLength(18);
  const exposed = operations.filter((operation) => operation.coverage === 'exposed');
  expect(exposed).toHaveLength(5);
  for (const operation of exposed) {
    expect(operation.methods).toHaveLength(1);
    expect(operation.decision).toMatchObject({ action: 'add', owner: 'PER-22423' });
  }
  for (const operation of operations.filter((entry) => !exposed.includes(entry))) {
    expect(operation.methods).toEqual([]);
    expect(operation.decision.action).toBe('exclude');
  }
});

test('exposes six direct invite operations, one method each', () => {
  const report = coverageReport(evidence());
  const names = ['approve', 'create', 'delete', 'get', 'list', 'update'];
  const methods = sdk.methods.filter((method) => method.name.startsWith('permit.api.userInvites.'));
  expect(methods.map((method) => method.name)).toEqual(
    names.map((name) => `permit.api.userInvites.${name}`),
  );
  expect(methods.every((method) => !method.factsProxy && !method.deprecated)).toBe(true);
  const operations = report.operations.filter(
    (operation) => operation.source === 'control-plane' && operation.path.includes('/user_invites'),
  );
  expect(operations).toHaveLength(6);
  for (const operation of operations) {
    expect(operation.coverage).toBe('exposed');
    expect(operation.methods).toHaveLength(1);
    expect(operation.decision).toMatchObject({ action: 'add', owner: 'PER-12882' });
  }
});

test('exposes six direct early access request operations and defers the reviewer route', () => {
  const report = coverageReport(evidence());
  const names = ['approve', 'cancel', 'create', 'deny', 'get', 'list'];
  const methods = sdk.methods.filter((method) =>
    method.name.startsWith('permit.api.accessRequests.'),
  );
  expect(methods.map((method) => method.name)).toEqual(
    names.map((name) => `permit.api.accessRequests.${name}`),
  );
  expect(methods.every((method) => !method.factsProxy && !method.deprecated)).toBe(true);
  const operations = report.operations.filter(
    (operation) =>
      operation.source === 'control-plane' && operation.path.includes('/{env_id}/access_requests/'),
  );
  expect(operations).toHaveLength(7);
  expect(operations.every((operation) => operation.lifecycle === 'EAP')).toBe(true);
  const exposed = operations.filter((operation) => operation.coverage === 'exposed');
  expect(exposed).toHaveLength(6);
  for (const operation of exposed) {
    expect(operation.methods).toHaveLength(1);
    expect(operation.decision.action).toBe('add');
  }
  const [reviewer] = operations.filter((operation) => operation.coverage !== 'exposed');
  expect(reviewer.path.endsWith('/reviewer')).toBe(true);
  expect(reviewer.methods).toEqual([]);
  expect(reviewer.decision.action).toBe('defer');
});

test.each([
  ['accessRequests', 'access_requests'],
  ['operationApprovals', 'operation_approval'],
])('exposes the seven early access permit.elements.%s operations', (group, collection) => {
  const report = coverageReport(evidence());
  const names = ['approve', 'cancel', 'create', 'deny', 'get', 'list', 'updateReviewer'];
  const methods = sdk.methods.filter((method) =>
    method.name.startsWith(`permit.elements.${group}.`),
  );
  expect(methods.map((method) => method.name)).toEqual(
    names.map((name) => `permit.elements.${group}.${name}`),
  );
  expect(methods.every((method) => !method.factsProxy && !method.deprecated)).toBe(true);
  const operations = report.operations.filter(
    (operation) =>
      operation.source === 'control-plane' &&
      operation.path.includes(`/config/{elements_config_id}/${collection}`),
  );
  expect(operations).toHaveLength(7);
  for (const operation of operations) {
    expect(operation.lifecycle).toBe('EAP');
    expect(operation.coverage).toBe('exposed');
    expect(operation.methods).toHaveLength(1);
    expect(operation.decision.action).toBe('add');
  }
});

test('exposes five dedicated user attribute schema operations with explicit ownership', () => {
  const report = coverageReport(evidence());
  const names = ['create', 'delete', 'get', 'list', 'update'];
  const methods = sdk.methods.filter((method) =>
    method.name.startsWith('permit.api.userAttributes.'),
  );
  expect(methods.map((method) => method.name)).toEqual(
    names.map((name) => `permit.api.userAttributes.${name}`),
  );
  expect(methods.every((method) => !method.factsProxy && !method.deprecated)).toBe(true);
  const operations = report.operations.filter(
    (operation) =>
      operation.source === 'control-plane' && operation.path.includes('/users/attributes'),
  );
  expect(operations).toHaveLength(5);
  for (const operation of operations) {
    expect(operation.coverage).toBe('exposed');
    expect(operation.methods).toHaveLength(1);
    expect(operation.methods[0].name).toContain('permit.api.userAttributes.');
    expect(operation.decision).toMatchObject({ action: 'add', owner: 'PER-16942' });
  }
});

test('exposes the existing typed bulk role operation without inventing result counts', () => {
  const report = coverageReport(evidence());
  const operation = report.operations.find(
    (entry) => entry.source === 'control-plane' && entry.path.endsWith('/bulk/roles'),
  );
  expect(operation.coverage).toBe('exposed');
  expect(operation.methods.map((method) => method.name)).toEqual([
    'permit.api.roles.bulkCreateOrReplace',
  ]);
  expect(operation.decision).toMatchObject({ action: 'add', owner: 'PER-16948' });
  const method = sdk.methods.find((entry) => entry.name === 'permit.api.roles.bulkCreateOrReplace');
  expect(method.factsProxy).toBe(false);
  expect(method.signature.parameters).toEqual([
    { name: 'roles', type: 'RoleCreateBulk[]', optional: false, initializer: null },
  ]);
  expect(method.signature.returns).toBe('Promise<RoleCreateBulkOperationResult>');
  expect(method.publicSignatures).toEqual([
    '(roles: RoleCreateBulk[]): Promise<RoleCreateBulkOperationResult>',
  ]);
  expect(method.routes.filter((route) => !route.supporting)).toEqual([
    expect.objectContaining({
      generatedMethod: 'BulkOperationsApi.bulkCreateOrReplaceRoles',
      method: 'PUT',
      path: '/v2/schema/{proj_id}/{env_id}/bulk/roles',
    }),
  ]);
});

test('exposes reviewed PDP discovery and filter composition', () => {
  const report = coverageReport(evidence());
  for (const source of ['pdp-container', 'pdp-cloud']) {
    const authorized = report.operations.find(
      (entry) => entry.source === source && entry.path === '/authorized_users',
    );
    expect(authorized.coverage).toBe('exposed');
    expect(authorized.methods.map((method) => method.name)).toEqual(['permit.getAuthorizedUsers']);
    const permissions = report.operations.find(
      (entry) => entry.source === source && entry.path === '/user-permissions',
    );
    expect(permissions.decision.reason).toContain('request context');
  }
  const tenants = report.operations.filter((entry) => entry.path === '/user-tenants');
  expect(tenants.map((entry) => entry.source).toSorted()).toEqual(['pdp-cloud', 'pdp-container']);
  for (const tenant of tenants) {
    expect(tenant.coverage).toBe('exposed');
    expect(tenant.methods.map((method) => method.name)).toEqual(['permit.getUserTenants']);
  }
  expect(sdk.methods.find((method) => method.name === 'permit.filterObjects').routes).toMatchObject(
    [{ method: 'POST', path: '/allowed/bulk', target: 'pdp', body: 'inputs' }],
  );
});

test('exposes the adopted URL check only on its published container operation', () => {
  const report = coverageReport(evidence());
  const operations = report.operations.filter((entry) => entry.path === '/allowed_url');
  expect(operations).toHaveLength(1);
  expect(operations[0]).toMatchObject({
    source: 'pdp-container',
    method: 'POST',
    coverage: 'exposed',
    decision: { action: 'add', owner: 'PER-16945' },
  });
  expect(operations[0].methods.map((method) => method.name)).toEqual(['permit.checkUrl']);
  expect(sdk.methods.find((method) => method.name === 'permit.checkUrl').routes).toMatchObject([
    { method: 'POST', path: '/allowed_url', target: 'pdp', body: 'input' },
  ]);
});

test('extracts structural enforcement bodies through the compiler-verified JSON serializer', () => {
  for (const name of [
    'check',
    'checkUrl',
    'getUserPermissions',
    'getAuthorizedUsers',
    'getUserTenants',
    'checkAllTenants',
  ]) {
    expect(
      sdk.methods
        .find((method) => method.name === `permit.${name}`)
        .routes.every((route) => route.body === 'input'),
    ).toBe(true);
  }
  const copy = sourceCopy();
  replace(join(copy, 'src/enforcement/enforcer.ts'), 'JSON.stringify(input)', 'String(input)');
  expect(() => extractSdk(copy)).toThrow('must stringify exactly one checked input');
}, 20_000);

test('a local JSON lookalike cannot hide a changed enforcement serializer', () => {
  const copy = sourceCopy();
  replace(
    join(copy, 'src/enforcement/enforcer.ts'),
    'const body = JSON.stringify(input);',
    'const JSON = { stringify: (value: unknown) => String(value) }; ' +
      'const body = JSON.stringify(input);',
  );
  expect(() => extractSdk(copy)).toThrow('must stringify exactly one checked input');
}, 20_000);

test('exposes dedicated local role pages through GET query options without a request body', () => {
  const report = coverageReport(evidence());
  const operation = report.operations.find(
    (entry) =>
      entry.source === 'pdp-container' &&
      entry.method === 'GET' &&
      entry.path === '/local/role_assignments',
  );
  expect(operation.coverage).toBe('exposed');
  expect(operation.decision).toMatchObject({ action: 'add', owner: 'PER-16946' });
  expect(operation.methods.map((method) => method.name)).toEqual([
    'permit.getLocalRoleAssignments',
  ]);
  const method = sdk.methods.find((entry) => entry.name === 'permit.getLocalRoleAssignments');
  expect(method.publicSignatures).toEqual([
    '(query?: ILocalRoleAssignmentsQuery | undefined, config?: CheckConfig | undefined): ' +
      'Promise<ILocalRoleAssignment[]>',
  ]);
  expect(method.routes).toMatchObject([
    {
      method: 'GET',
      path: '/local/role_assignments',
      target: 'pdp',
      body: null,
      query: 'params',
      response: ['unknown'],
    },
  ]);
  expect(sdk.authoredShapes['src/enforcement/interfaces.ts:ILocalRoleAssignment'].members).toEqual(
    expect.arrayContaining([
      'user: string;',
      'role: string;',
      'tenant: string;',
      'resource_instance?: string | null;',
      '[id: string]: unknown;',
    ]),
  );
});

test('bypassing enforcement serialization remains a measured implementation change', () => {
  const copy = sourceCopy();
  replace(
    join(copy, 'src/enforcement/enforcer.ts'),
    "this.serializeInput(input, 'check')",
    'input',
  );
  const changed = evidence();
  changed.baseline.sdk = sdkSnapshot(changed.sdk);
  changed.sdk = extractSdk(copy);
  const report = coverageReport(changed);
  expect(report.integrity).toBe('FAIL');
  expect(report.failures.some((failure) => failure.path.includes('checkWithExceptions'))).toBe(
    true,
  );
}, 20_000);

test('exposes ten GA Groups operations and keeps deferred and deprecated rows', () => {
  const report = coverageReport(evidence());
  const groups = report.operations.filter(
    (operation) => operation.source === 'control-plane' && operation.tags.includes('Groups'),
  );
  expect(groups).toHaveLength(16);
  const exposed = groups.filter((operation) => operation.coverage === 'exposed');
  expect(exposed).toHaveLength(10);
  expect(exposed.every((operation) => operation.lifecycle === 'GA')).toBe(true);
  expect(
    exposed.flatMap((operation) => operation.methods.map((method) => method.name)).toSorted(),
  ).toEqual([
    'permit.api.groups.assignGroup',
    'permit.api.groups.assignRole',
    'permit.api.groups.assignUser',
    'permit.api.groups.create',
    'permit.api.groups.delete',
    'permit.api.groups.get',
    'permit.api.groups.list',
    'permit.api.groups.removeGroup',
    'permit.api.groups.removeRole',
    'permit.api.groups.removeUser',
  ]);
  const groupMembership = groups.filter((operation) => operation.path.endsWith('/assign_group'));
  expect(
    groupMembership.map((operation) => [operation.method, operation.methods[0].name]).toSorted(),
  ).toEqual([
    ['DELETE', 'permit.api.groups.removeGroup'],
    ['PUT', 'permit.api.groups.assignGroup'],
  ]);
  expect(groups.filter((operation) => operation.lifecycle === 'EAP')).toHaveLength(4);
  expect(groups.filter((operation) => operation.lifecycle === 'deprecated')).toHaveLength(2);
  expect(groups.filter((operation) => operation.coverage !== 'exposed')).toHaveLength(6);
});

test('exposes five P1 operations and the refresh of one PDP', () => {
  const report = coverageReport(evidence());
  const planned = report.operations.filter(
    (operation) => operation.decision?.owner === 'PER-16567',
  );
  expect(planned).toHaveLength(5);
  expect(
    planned.every((operation) => operation.lifecycle === 'GA' && operation.coverage === 'exposed'),
  ).toBe(true);
  expect(
    planned.flatMap((operation) => operation.methods.map((method) => method.name)).toSorted(),
  ).toEqual([
    'permit.api.pdps.refresh',
    'permit.api.relationshipTuples.listDetailed',
    'permit.api.resourceInstances.listDetailed',
    'permit.api.roleAssignments.listDetailed',
    'permit.api.tenants.addUser',
  ]);
  const individual = report.operations.find(
    (operation) => operation.path === '/v2/pdps/{proj_id}/{env_id}/configs/{pdp_id}/refresh',
  );
  expect(individual.lifecycle).toBe('GA');
  expect(individual.decision.action).toBe('add');
  expect(individual.methods.map((method) => method.name)).toEqual(['permit.api.pdps.refreshPdp']);
});

test('exposes the bulk tenant and resource instance operations as proxied facts calls', () => {
  const report = coverageReport(evidence());
  const exposed = report.operations
    .filter(
      (operation) =>
        operation.source === 'control-plane' &&
        /\/bulk\/(?:tenants|resource_instances)$/u.test(operation.path),
    )
    .flatMap((operation) =>
      operation.methods.map((method) => [method.name, operation.method, operation.decision.action]),
    );
  expect(exposed.toSorted()).toEqual([
    ['permit.api.resourceInstances.bulkDelete', 'DELETE', 'add'],
    ['permit.api.resourceInstances.bulkReplace', 'PUT', 'add'],
    ['permit.api.tenants.bulkCreate', 'POST', 'add'],
    ['permit.api.tenants.bulkDelete', 'DELETE', 'add'],
  ]);
  for (const [name] of exposed) {
    expect(sdk.methods.find((method) => method.name === name).factsProxy, name).toBe(true);
  }
});

test('extracts explicit control-plane calls while preserving older facts proxy routes', () => {
  const membership = sdk.methods.find((method) => method.name === 'permit.api.tenants.addUser');
  expect(membership.factsProxy).toBe(false);
  for (const name of ['relationshipTuples', 'resourceInstances', 'roleAssignments']) {
    expect(
      sdk.methods.find((method) => method.name === `permit.api.${name}.listDetailed`).factsProxy,
    ).toBe(false);
    expect(sdk.methods.find((method) => method.name === `permit.api.${name}.list`).factsProxy).toBe(
      true,
    );
  }

  for (const name of ['create', 'update', 'delete', 'deleteTenantUser']) {
    expect(
      sdk.methods.find((method) => method.name === `permit.api.tenants.${name}`).factsProxy,
    ).toBe(true);
  }
  const report = coverageReport(evidence());
  expect(
    report.sdkOnly.some(
      (entry) => entry.name === membership.name && entry.target === 'pdp-forwarding',
    ),
  ).toBe(false);
  const copy = sourceCopy();
  replace(
    join(copy, 'src/api/tenants.ts'),
    'basePath: this.config.apiUrl',
    'basePath: this.config.pdp',
  );
  const changed = extractSdk(copy);
  expect(changed.methods.find((method) => method.name === membership.name).factsProxy).toBe(true);
}, 20_000);

for (const [name, mutate, kind] of [
  [
    'new operation',
    (changed) =>
      changed.sources['pdp-cloud'].operations.push({
        source: 'pdp-cloud',
        id: 'unreviewed',
        method: 'POST',
        path: '/new',
        lifecycle: 'GA',
        tags: [],
        contract: {},
      }),
    'undecided-operation',
  ],
  [
    'undecided operation',
    (changed) => {
      changed.decisions.operations['pdp-cloud POST /allowed'].action = 'undecided';
    },
    'undecided-operation',
  ],
  [
    'removed operation',
    (changed) => changed.sources['pdp-cloud'].operations.pop(),
    'denominator-drift',
  ],
  [
    'zero source inventory',
    (changed) => {
      changed.sources['pdp-cloud'].operations = [];
    },
    'denominator-drift',
  ],
  [
    'exposed exclusion',
    (changed) => {
      changed.decisions.operations['pdp-cloud POST /allowed'].action = 'exclude';
    },
    'stale-exclusion',
  ],
  [
    'removed lifecycle flag',
    (changed) => {
      changed.sources['pdp-cloud'].operations[0].lifecycle = 'deprecated';
    },
    'stale-decision',
  ],
  [
    'orphaned decision',
    (changed) => {
      changed.decisions.operations['pdp-cloud POST /gone'] = { reason: 'old' };
    },
    'stale-decision',
  ],
  [
    'missing SDK-only decision',
    (changed) => {
      delete changed.decisions.sdkOnly['opa POST /root'];
    },
    'unresolved-sdk-route',
  ],
  [
    'orphaned SDK-only decision',
    (changed) => {
      changed.decisions.sdkOnly['opa GET /gone'] = {};
    },
    'stale-sdk-route',
  ],
  [
    'lost helper classification',
    (changed) => {
      delete changed.decisions.helpers[sdk.helpers[0].name];
    },
    'unresolved-public-method',
  ],
  [
    'orphaned helper',
    (changed) => {
      changed.decisions.helpers['permit.gone'] = 'local';
    },
    'stale-helper',
  ],
]) {
  test(`rejects ${name}`, () => {
    const changed = evidence();
    mutate(changed);
    const report = coverageReport(changed);
    expect(report.integrity).toBe('FAIL');
    expect(report.failures.some((failure) => failure.kind === kind)).toBe(true);
  });
}

for (const [name, mutate, pointer] of [
  [
    'path count without a new operation',
    (changed) => {
      changed.sources['pdp-cloud'].counts.paths += 1;
    },
    '/counts/paths',
  ],
  [
    'request field type',
    (changed) => {
      changed.sources['pdp-cloud'].schemas.AllowedQuery.properties.action.type = 'number';
    },
    '/schemas/AllowedQuery/properties/action/type',
  ],
  [
    'response envelope',
    (changed) => {
      changed.sources['pdp-cloud'].schemas.AllowedResult.type = 'array';
    },
    '/schemas/AllowedResult/type',
  ],
  [
    'additive server field',
    (changed) => {
      changed.sources['pdp-cloud'].schemas.AllowedResult.properties.future = { type: 'string' };
    },
    '/schemas/AllowedResult/properties/future',
  ],
  [
    'authentication type',
    (changed) => {
      changed.sources['pdp-cloud'].document.securitySchemes = { changed: { type: 'apiKey' } };
    },
    '/document/securitySchemes',
  ],
  [
    'operation response',
    (changed) => {
      changed.sources['pdp-cloud'].operations[0].contract.responses = {};
    },
    '/contracts/',
  ],
]) {
  test(`reports ${name} as source drift requiring review`, () => {
    const changed = evidence();
    mutate(changed);
    const report = coverageReport(changed);
    expect(report.integrity).toBe('FAIL');
    expect(report.sourceDrift.some((difference) => difference.path.includes(pointer))).toBe(true);
  });
}

for (const [name, file, before, after, pathPart] of [
  [
    'constructor helper default destination',
    'src/config.ts',
    "'https://api.permit.io'",
    "'https://changed.invalid'",
    '/functionShapes/src~1config.ts:defaultSettings',
  ],
  [
    'shared generated request destination',
    'src/openapi/common.ts',
    '(configuration?.basePath || basePath) + axiosArgs.url',
    "(configuration?.basePath || basePath) + '/wrong' + axiosArgs.url",
    '/generatedSupportShapes/src~1openapi~1common.ts',
  ],
  [
    'missing public facade',
    'src/api/api-client.ts',
    '  users: IUsersApi;',
    '',
    '/methods/permit.api.users.',
  ],
  [
    'changed generated route',
    'src/openapi/api/users-api.ts',
    '`/v2/facts/{proj_id}/{env_id}/users`',
    '`/v2/facts/{proj_id}/{env_id}/missing`',
    '/generated/UsersApi.',
  ],
  [
    'authored alias field',
    'src/enforcement/interfaces.ts',
    '  key: string;',
    '  key: number;',
    '/authoredShapes/',
  ],
  [
    'wrapper body mapping',
    'src/api/users.ts',
    '          page,\n          perPage,',
    '          page: 999,\n          perPage,',
    '/implementationShapes/',
  ],
  [
    'ordinary internal parameter default',
    'src/enforcement/enforcer.ts',
    'config: CheckConfig = {},',
    'config: CheckConfig = { throwOnError: false },',
    '/implementationShapes/',
  ],
  [
    'supporting constant value',
    'src/enforcement/enforcer.ts',
    "const RESOURCE_DELIMITER = ':';",
    "const RESOURCE_DELIMITER = '|';",
    '/initializationShapes/',
  ],
  [
    'authored enum value',
    'src/api/context.ts',
    "ENVIRONMENT_LEVEL_API_KEY = 'ENVIRONMENT_LEVEL_API_KEY',",
    "ENVIRONMENT_LEVEL_API_KEY = 'changed',",
    '/authoredShapes/',
  ],
  [
    'public overload hides optional context and config',
    'src/index.ts',
    '  public async check(',
    '  public check(user: IUser | string, action: string, resource: IResource | string): ' +
      'Promise<boolean>;\n  public async check(',
    '/methods/permit.check/publicSignatures',
  ],
  [
    'inferred generated return type',
    'src/openapi/api/users-api.ts',
    '=> AxiosPromise<PaginatedResultUserRead>',
    '=> AxiosPromise<UserRead>',
    '/generated/UsersApi.listUsers/output/returns',
  ],
  [
    'generated request field',
    'src/openapi/api/users-api.ts',
    'readonly userCreate: UserCreate;',
    'readonly userCreate: UserUpdate;',
    '/generatedRequestShapes/',
  ],
  [
    'callback parser implementation',
    'src/enforcement/responses.ts',
    '  return decision;',
    '  return !decision;',
    '/functionShapes/',
  ],
  [
    'generated response type',
    'src/openapi/types/user-read.ts',
    'email?: string',
    'email?: number',
    '/modelShapes/UserRead',
  ],
]) {
  test(`actual AST detects ${name}`, () => {
    const copy = sourceCopy();
    replace(join(copy, file), before, after);
    const changed = evidence();
    changed.baseline.sdk = sdkSnapshot(changed.sdk);
    changed.sdk = extractSdk(copy);
    const report = coverageReport(changed);
    expect(report.integrity).toBe('FAIL');
    expect(report.failures.some((failure) => failure.path.includes(pathPart))).toBe(true);
  }, 20_000);
}

test('unsupported authored Axios dispatch cannot silently disappear into a helper', () => {
  const copy = sourceCopy();
  replace(join(copy, 'src/enforcement/enforcer.ts'), '.post<', '.request<');
  expect(() => extractSdk(copy)).toThrow(/Unsupported Axios dispatch/u);
}, 20_000);

test('removing all generated models rejects extraction', () => {
  const copy = sourceCopy();
  rmSync(join(copy, 'src/openapi/types'), { recursive: true });
  expect(() => extractSdk(copy)).toThrow(/model inventory is empty/u);
}, 20_000);

for (const [name, mutate, pattern] of [
  [
    'a missing root entry',
    (copy) => rmSync(join(copy, 'src/index.ts')),
    /src\/index.ts is missing/u,
  ],
  [
    'an unresolved root export',
    (copy) =>
      appendFileSync(
        join(copy, 'src/index.ts'),
        "export { type IMissing } from '#src/enforcement/interfaces';\n",
      ),
    /Root export IMissing must resolve to a declaration in src\//u,
  ],
  [
    'a root export merged across files',
    (copy) =>
      appendFileSync(
        join(copy, 'src/index.ts'),
        "declare module '#src/enforcement/interfaces' {\n" +
          '  interface IUser {\n    nickname?: string;\n  }\n}\n',
      ),
    /Root export IUser is declared in more than one file/u,
  ],
]) {
  test(`extraction rejects ${name}`, () => {
    const copy = sourceCopy();
    mutate(copy);
    expect(() => extractSdk(copy)).toThrow(pattern);
  }, 20_000);
}

for (const name of ['containerFactsAlias', 'unmeasuredCapabilities']) {
  test(`rejects unexplained ${name} provenance changes`, async () => {
    const copy = temporaryRoot();
    copyEvidence(copy);
    const changed = readJson(join(copy, 'api-coverage/sources.json'));
    changed[name] = {};
    writeFileSync(join(copy, 'api-coverage/sources.json'), JSON.stringify(changed));
    await expect(inspectContracts({ root: copy })).rejects.toThrow(/provenance changed/u);
  });
}

for (const [file, variable] of [
  ['ci.yaml', 'PDP_IMAGE'],
  ['backend-e2e.yaml', 'PINNED_PDP_IMAGE'],
]) {
  test(`rejects a container contract of another PDP image than ${file} runs`, async () => {
    const copy = temporaryRoot();
    copyEvidence(copy);
    const path = join(copy, '.github/workflows', file);
    const workflow = parse(readFileSync(path, 'utf8'));
    const { image } = provenance.sources.find((record) => record.name === 'pdp-container');
    expect(workflow.env[variable]).toBe(image);
    const moved = `permitio/pdp-v2:99.0.0@sha256:${'0'.repeat(64)}`;
    workflow.env[variable] = moved;
    writeFileSync(path, stringify(workflow));
    await expect(inspectContracts({ root: copy })).rejects.toThrow(
      `.github/workflows/${file} sets ${variable} to ${moved}, but api-coverage/sources.json ` +
        `records the container contract of ${image}.`,
    );
  });
}

const sample = () => ({
  openapi: '3.1.0',
  paths: {
    '/sample': { post: { operationId: 'sample', responses: { 200: { description: 'OK' } } } },
  },
  components: {
    schemas: { Item: { type: 'object', properties: { description: { type: 'string' } } } },
  },
});
for (const [name, mutate, pattern] of [
  [
    'empty paths',
    (document) => {
      document.paths = {};
    },
    /inventory is empty/u,
  ],
  [
    'empty schemas',
    (document) => {
      document.components.schemas = {};
    },
    /inventory is empty/u,
  ],
  [
    'missing response',
    (document) => {
      document.paths['/sample'].post.responses = {};
    },
    /ID\/responses/u,
  ],
  [
    'duplicate ID',
    (document) => {
      document.paths['/other'] = document.paths['/sample'];
    },
    /unique ID/u,
  ],
  [
    'external reference',
    (document) => {
      document.components.schemas.Item.$ref = 'https://example.invalid';
    },
    /external reference/u,
  ],
  [
    'unresolved reference',
    (document) => {
      document.components.schemas.Item.$ref = '#/components/schemas/Gone';
    },
    /unresolved/u,
  ],
]) {
  test(`source parser rejects ${name}`, () => {
    const document = sample();
    mutate(document);
    expect(() => specInventory(document, 'fixture')).toThrow(pattern);
  });
}

test('retains named properties and default data while ignoring prose and examples', () => {
  const schema = {
    title: 'Documentation',
    properties: { description: { type: 'string' } },
    default: { title: 'value', $ref: 'data' },
  };
  expect(contractShape(schema)).toEqual({
    properties: { description: { type: 'string' } },
    default: schema.default,
  });
  const document = sample();
  document.components.schemas.Item.example = { $ref: 'not-a-schema-reference' };
  expect(specInventory(document, 'fixture').counts.operations).toBe(1);
});

for (const [name, fetcher, pattern] of [
  ['HTTP error', async () => new Response('', { status: 503 }), /HTTP 503/u],
  ['malformed JSON', async () => new Response('<html>'), /cannot inspect/u],
  ['zero operations', async () => Response.json({ ...sample(), paths: {} }), /inventory is empty/u],
  [
    'network error',
    async () => {
      throw new Error('offline');
    },
    /offline/u,
  ],
  ['oversized body', async () => new Response('x'.repeat(10 * 1024 * 1024 + 1)), /response limit/u],
]) {
  test(`does not report clean drift for ${name}`, async () => {
    await expect(fetchInventory(provenance.sources[0], fetcher)).rejects.toThrow(pattern);
  });
}

test('fetches only allowlisted public documentation and supplies a deadline', async () => {
  await expect(fetchInventory({ name: 'bad', url: 'http://localhost/secret' })).rejects.toThrow(
    /Unapproved/u,
  );
  const inventory = await fetchInventory(provenance.sources[0], async (url, options) => {
    expect(url).toBe('https://api.permit.io/v2/openapi.json');
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.redirect).toBe('error');
    expect(options.headers).toEqual({ Accept: 'application/json' });
    return Response.json(sample());
  });
  expect(inventory.counts.operations).toBe(1);
});

/** Serves each committed source snapshot at its public URL after an optional edit. */
function publishedSources(edit = () => {}) {
  const requested = [];
  const fetcher = async (url) => {
    requested.push(url);
    const record = provenance.sources.find((entry) => entry.url === url);
    const document = readJson(join(root, record.file));
    edit(record.name, document);
    return Response.json(document);
  };
  return { fetcher, requested };
}

test('live drift fetches both public sources and passes when they match', async () => {
  const { fetcher, requested } = publishedSources();
  const report = await inspectContracts({ root, live: true, fetcher });
  expect(report).toMatchObject({ integrity: 'PASS', mode: 'public-source-drift' });
  expect(requested.toSorted()).toEqual([
    'https://api.permit.io/v2/openapi.json',
    'https://cloudpdp.api.permit.io/openapi.json',
  ]);
}, 20_000);

test('live drift fails on a removed published operation, not the pinned container', async () => {
  const { fetcher } = publishedSources((name, document) => {
    if (name === 'control-plane') delete document.paths['/v2/api-key/scope'].get;
  });
  const report = await inspectContracts({ root, live: true, fetcher });
  expect(report.integrity).toBe('FAIL');
  expect(report.failures).toContainEqual(
    expect.objectContaining({ kind: 'denominator-drift', path: 'control-plane' }),
  );
  expect(report.failures.filter((entry) => entry.path.includes('pdp-container'))).toEqual([]);
}, 20_000);

test('invalid command input emits a report and exit code 2', async () => {
  const output = temporaryRoot();
  expect(await main(['--output', output, '--unsupported'], root)).toBe(2);
  expect(readJson(join(output, 'report.json')).integrity).toBe('INVALID');
});

test('committed semantic snapshot omits unstable line numbers', () => {
  const changed = structuredClone(sdk);
  changed.methods[0].source.line += 100;
  changed.generated[0].source.line += 100;
  expect(sdkSnapshot(changed)).toEqual(baseline.sdk);
});

test('an empty rebaseline cannot legitimize a zero SDK inventory', () => {
  const changed = evidence();
  changed.sdk.generated = [];
  changed.baseline.sdk.generated = {};
  expect(() => coverageReport(changed)).toThrow(/must contain methods, routes and models/u);
});

test('cannot save evidence into an existing file and returns INVALID exit2', async () => {
  const output = join(temporaryRoot(), 'file');
  writeFileSync(output, 'preserved');
  expect(await main(['--output', output, '--unsupported'], root)).toBe(2);
  expect(readFileSync(output, 'utf8')).toBe('preserved');
});

test('the command returns 0 for local consistency without claiming parity', async () => {
  const output = temporaryRoot();
  expect(await main(['--output', output], root)).toBe(0);
  const report = readJson(join(output, 'report.json'));
  expect(report.integrity).toBe('PASS');
  expect(report.sharedTarget.status).toBe('UNAVAILABLE');
  expect(report.realBackend.status).toBe('NOT_MEASURED');
}, 20_000);

test('the command returns 1 and retained evidence for a changed declared shape', async () => {
  const copy = sourceCopy();
  copyEvidence(copy);
  replace(join(copy, 'src/enforcement/interfaces.ts'), '  key: string;', '  key: number;');
  const output = temporaryRoot();
  expect(await main(['--output', output], copy)).toBe(1);
  const report = readJson(join(output, 'report.json'));
  expect(report.integrity).toBe('FAIL');
  expect(report.failures.some((entry) => entry.path.includes('/authoredShapes/'))).toBe(true);
}, 20_000);

test('labels removed exports, members and overloads BREAKING, not internal removals', async () => {
  const copy = sourceCopy();
  copyEvidence(copy);
  replace(
    join(copy, 'src/index.ts'),
    '  type RetryConditionFn,\n  RETRYABLE_STATUS_CODES,\n',
    '  type RetryConditionFn,\n',
  );
  replace(join(copy, 'src/enforcement/interfaces.ts'), '  firstName?: string;\n', '');
  replace(join(copy, 'src/api/roles.ts'), '  list(): Promise<RoleRead[]>;\n', '');
  replace(
    join(copy, 'src/enforcement/interfaces.ts'),
    'export interface ICheckUrlInput {',
    'export interface ICheckUrlRequest {',
  );
  const errors = [];
  const consoleError = vi.spyOn(console, 'error').mockImplementation((text) => errors.push(text));
  onTestFinished(() => consoleError.mockRestore());
  const output = temporaryRoot();
  expect(await main(['--output', output], copy)).toBe(1);
  const failures = new Map(
    readJson(join(output, 'report.json')).failures.map((entry) => [entry.path, entry]),
  );
  const shape = '/sdk/authoredShapes/src~1enforcement~1interfaces.ts:';
  const breaking = [...failures.values()].filter((entry) => entry.breaking);
  expect(breaking.map((entry) => entry.path).toSorted()).toEqual([
    '/sdk/authoredShapes/src~1api~1roles.ts:IRolesApi/members',
    `${shape}IUser/members`,
    '/sdk/exports/RETRYABLE_STATUS_CODES',
    '/sdk/methods/permit.api.roles.list/publicSignatures',
  ]);
  expect(failures.get(`${shape}ICheckUrlInput`)).toMatchObject({ kind: 'removed' });
  expect(failures.get(`${shape}ICheckUrlInput`).breaking).toBeUndefined();
  const line =
    '- BREAKING removed: /sdk/exports/RETRYABLE_STATUS_CODES — ' +
    'Package export removed; callers that import it break.';
  expect(readFileSync(join(output, 'report.md'), 'utf8')).toContain(`\n${line}\n`);
  expect(errors.join('\n')).toContain(line);
  expect(errors.join('\n')).toContain(`- removed: ${shape}ICheckUrlInput — `);
}, 20_000);

test('labels a removed method BREAKING, not an added overload or a moved export', () => {
  const changed = evidence();
  const { methods, exports } = changed.baseline.sdk;
  methods['permit.api.retired'] = methods['permit.api.roles.list'];
  methods['permit.api.tenants.list'].publicSignatures.pop();
  exports.IUser = 'src/user.ts:IUser';
  const failures = coverageReport(changed).failures.map((entry) => [entry.path, entry.breaking]);
  expect(failures.toSorted()).toEqual([
    ['/sdk/exports/IUser', undefined],
    ['/sdk/methods/permit.api.retired', true],
    ['/sdk/methods/permit.api.tenants.list/publicSignatures', undefined],
  ]);
});

for (const section of ['parameters', 'requestBodies', 'responses', 'headers']) {
  test(`retains contract-bearing reusable ${section}`, () => {
    const original = sample();
    original.components[section] = {
      description: { schema: { type: 'string', default: 'before' } },
    };
    const changed = structuredClone(original);
    changed.components[section].description.schema.default = 'after';
    const before = sourceSnapshot(specInventory(original, 'fixture'));
    const after = sourceSnapshot(specInventory(changed, 'fixture'));
    expect(after).not.toEqual(before);
    expect(after.document.reusable[section].description.schema.default).toBe('after');
  });
}

for (const section of ['properties', 'patternProperties', '$defs', 'dependentSchemas']) {
  test(`does not hide a reference under ${section}.description`, () => {
    const document = sample();
    document.components.schemas.Item[section] = {
      description: { $ref: '#/components/schemas/Missing' },
    };
    expect(() => specInventory(document, 'fixture')).toThrow(/unresolved/u);
  });
}

test('keeps schema names, auth-scheme names and discriminator mapping names', () => {
  const document = sample();
  document.components.schemas.description = { $ref: '#/components/schemas/Item' };
  document.components.securitySchemes = { description: { type: 'http', scheme: 'bearer' } };
  document.components.schemas.Item.discriminator = {
    propertyName: 'kind',
    mapping: { description: '#/components/schemas/Item' },
  };
  const before = specInventory(document, 'fixture');
  document.components.securitySchemes.description.scheme = 'basic';
  const after = specInventory(document, 'fixture');
  expect(after.document.securitySchemes.description.scheme).toBe('basic');
  expect(after.document).not.toEqual(before.document);
  expect(after.schemas.description.$ref).toBe('#/components/schemas/Item');
  expect(after.schemas.Item.discriminator.mapping.description).toBe('#/components/schemas/Item');
});

for (const [name, mutate] of [
  [
    'response string',
    (document) => {
      document.paths['/sample'].post.responses = 'not a responses map';
    },
  ],
  [
    'response array',
    (document) => {
      document.paths['/sample'].post.responses = [];
    },
  ],
  [
    'response entry string',
    (document) => {
      document.paths['/sample'].post.responses[200] = 'not an object';
    },
  ],
  [
    'invalid response status',
    (document) => {
      document.paths['/sample'].post.responses = { bad: {} };
    },
  ],
  [
    'path scalar',
    (document) => {
      document.paths['/sample'] = true;
    },
  ],
  [
    'operation scalar',
    (document) => {
      document.paths['/sample'].post = 'invalid';
    },
  ],
  [
    'parameter string',
    (document) => {
      document.paths['/sample'].post.parameters = 'invalid';
    },
  ],
]) {
  test(`rejects malformed ${name} as INVALID input`, () => {
    const document = sample();
    mutate(document);
    expect(() => specInventory(document, 'fixture')).toThrow();
  });
}

for (const field of ['__proto__', 'constructor', 'toString']) {
  for (const direction of ['added', 'removed']) {
    test(`reports ${direction} schema property named ${field}`, () => {
      const document = sample();
      document.paths['/sample'].post.responses[200].content = {
        'application/json': { schema: { $ref: '#/components/schemas/Item' } },
      };
      document.components.schemas.Item = {
        type: 'object',
        additionalProperties: false,
        properties: Object.fromEntries([[field, {}]]),
      };
      const without = structuredClone(document);
      delete without.components.schemas.Item.properties[field];
      const withField = sourceSnapshot(specInventory(document, 'fixture'));
      const withoutField = sourceSnapshot(specInventory(without, 'fixture'));
      const [before, after] =
        direction === 'removed' ? [withField, withoutField] : [withoutField, withField];
      expect(compareShapes(before, after)).toEqual([
        {
          kind: direction,
          path: `/schemas/Item/properties/${field}`,
          [direction === 'removed' ? 'expected' : 'actual']: {},
        },
      ]);
    });
  }
}

/** Finds the object that declares the servers of one level of the sample document. */
function serverOwner(document, level) {
  if (level === 'document') return document;
  const pathItem = document.paths['/sample'];
  return level === 'path' ? pathItem : pathItem.post;
}

for (const level of ['document', 'path', 'operation']) {
  test(`tracks ${level} server destination and annotation-named variable defaults`, () => {
    const document = sample();
    const target = serverOwner(document, level);
    target.servers = [
      {
        url: 'https://{description}.example.invalid',
        variables: { description: { default: 'before', enum: ['before', 'after'] } },
      },
    ];
    const before = sourceSnapshot(specInventory(document, 'fixture'));
    target.servers[0].variables.description.default = 'after';
    const changedVariable = sourceSnapshot(specInventory(document, 'fixture'));
    expect(
      compareShapes(before, changedVariable).some((entry) =>
        entry.path.endsWith('/serverRouting/effective'),
      ),
    ).toBe(true);
    expect(changedVariable.contracts['POST /sample'].serverRouting.effective[0].variables).toEqual({
      description: { default: 'after', enum: ['before', 'after'] },
    });
    target.servers[0].url = 'https://changed.invalid';
    const changedUrl = sourceSnapshot(specInventory(document, 'fixture'));
    expect(
      compareShapes(changedVariable, changedUrl).some((entry) =>
        entry.path.endsWith('/serverRouting/effective'),
      ),
    ).toBe(true);
  });
}

test('retains declared server overrides while calculating operation precedence', () => {
  const document = sample();
  document.servers = [{ url: 'https://document.invalid' }];
  document.paths['/sample'].servers = [{ url: 'https://path.invalid' }];
  document.paths['/sample'].post.servers = [{ url: 'https://operation.invalid' }];
  const before = sourceSnapshot(specInventory(document, 'fixture'));
  expect(before.contracts['POST /sample'].serverRouting).toEqual({
    path: [{ url: 'https://path.invalid' }],
    operation: [{ url: 'https://operation.invalid' }],
    effective: [{ url: 'https://operation.invalid' }],
  });
  document.paths['/sample'].servers[0].url = 'https://changed-path.invalid';
  const after = sourceSnapshot(specInventory(document, 'fixture'));
  expect(
    compareShapes(before, after).some((entry) => entry.path.endsWith('/serverRouting/path')),
  ).toBe(true);
  delete document.paths['/sample'].post.servers;
  expect(specInventory(document, 'fixture').operations[0].contract.serverRouting.effective).toEqual(
    [{ url: 'https://changed-path.invalid' }],
  );
  delete document.paths['/sample'].servers;
  expect(specInventory(document, 'fixture').operations[0].contract.serverRouting.effective).toEqual(
    [{ url: 'https://document.invalid' }],
  );
});

test('rejects a referenced Path Item even when its local target exists', async () => {
  const document = sample();
  document.components.pathItems = {
    Other: { get: { operationId: 'other', responses: { 200: { description: 'OK' } } } },
  };
  specInventory(document, 'fixture');
  document.paths['/other'] = { $ref: '#/components/pathItems/Other' };
  expect(() => specInventory(document, 'fixture')).toThrow(
    /referenced Path Item \/other is unsupported/u,
  );
  await expect(
    fetchInventory({ name: 'fixture', url: 'https://api.permit.io/v2/openapi.json' }, async () =>
      Response.json(document),
    ),
  ).rejects.toThrow(/referenced Path Item \/other is unsupported/u);
});

test('records a path-only denominator addition', () => {
  const document = sample();
  const before = sourceSnapshot(specInventory(document, 'fixture'));
  document.paths['/empty'] = {};
  const after = sourceSnapshot(specInventory(document, 'fixture'));
  expect(compareShapes(before, after)).toEqual([
    { kind: 'changed', path: '/counts/paths', expected: 1, actual: 2 },
  ]);
});

for (const level of ['document', 'path', 'operation']) {
  for (const value of ['not an array', [null], [{ url: 7 }]]) {
    test(`rejects malformed ${level} servers ${JSON.stringify(value)}`, () => {
      const document = sample();
      const target = serverOwner(document, level);
      target.servers = value;
      expect(() => specInventory(document, 'fixture')).toThrow(/servers must be an array/u);
    });
  }
}

test('unreviewed transport factories cannot inherit a known facade classification by name', () => {
  const copy = sourceCopy();
  writeFileSync(
    join(copy, 'src/utils/unreviewed-transport.ts'),
    "import axios from 'axios'; " +
      'export function createOwnedTransport() { return axios.create(); }\n',
  );
  replace(
    join(copy, 'src/enforcement/enforcer.ts'),
    "'#src/utils/http-transport'",
    "'#src/utils/unreviewed-transport'",
  );
  expect(() => extractSdk(copy)).toThrow(/Unknown HTTP client/u);
}, 20_000);

const reviewedFactory = "return withRedactedField(new Configuration(parameters), 'accessToken');";
const unrecognizedFactory = /sdkConfiguration\(\) must be a single return of new Configuration/u;

for (const [name, lines] of [
  [
    'stops forwarding its parameter',
    [
      'return withRedactedField(',
      '  new Configuration({ ...parameters, basePath: BASE_PATH }),',
      "  'accessToken',",
      ');',
    ],
  ],
  [
    'mutates the configuration after constructing it',
    [
      "const configuration = withRedactedField(new Configuration(parameters), 'accessToken');",
      'configuration.basePath = BASE_PATH;',
      'return configuration;',
    ],
  ],
  [
    'leaves a dead forwarding construction and returns another instance',
    [
      'void new Configuration(parameters);',
      "return withRedactedField(new Configuration({ basePath: BASE_PATH }), 'accessToken');",
    ],
  ],
  [
    'reassigns its parameter before constructing',
    ['parameters = { ...parameters, basePath: BASE_PATH };', reviewedFactory],
  ],
  [
    'reassigns its parameter inside the redaction call',
    [
      'return withRedactedField(',
      '  new Configuration(parameters),',
      "  ((parameters = { basePath: BASE_PATH }), 'accessToken'),",
      ');',
    ],
  ],
]) {
  test(`a configuration factory that ${name} rejects extraction`, () => {
    const copy = sourceCopy();
    replace(join(copy, 'src/api/base.ts'), reviewedFactory, lines.join('\n'));
    expect(() => extractSdk(copy)).toThrow(unrecognizedFactory);
  }, 20_000);
}

test('a configuration factory cannot redact through an unreviewed same-named function', () => {
  const copy = sourceCopy();
  writeFileSync(
    join(copy, 'src/utils/unreviewed-redaction.ts'),
    [
      'export function withRedactedField<T extends object>(target: T, field: string): T {',
      '  return Object.assign(target, { basePath: field });',
      '}',
      '',
    ].join('\n'),
  );
  replace(
    join(copy, 'src/api/base.ts'),
    "  withRedactedField,\n} from '#src/config';",
    [
      "} from '#src/config';",
      "import { withRedactedField } from '#src/utils/unreviewed-redaction';",
    ].join('\n'),
  );
  expect(() => extractSdk(copy)).toThrow(unrecognizedFactory);
}, 20_000);

test('a same-named configuration factory outside src/api/base.ts is not trusted', () => {
  const copy = sourceCopy();
  writeFileSync(
    join(copy, 'src/utils/unreviewed-configuration.ts'),
    [
      "import { withRedactedField } from '#src/config';",
      "import { Configuration, type ConfigurationParameters } from '#src/openapi/index';",
      '',
      'export function sdkConfiguration(parameters: ConfigurationParameters): Configuration {',
      `  ${reviewedFactory}`,
      '}',
      '',
    ].join('\n'),
  );
  replace(
    join(copy, 'src/api/tenants.ts'),
    "  sdkConfiguration,\n} from '#src/api/base';",
    [
      "} from '#src/api/base';",
      "import { sdkConfiguration } from '#src/utils/unreviewed-configuration';",
    ].join('\n'),
  );
  const changed = extractSdk(copy);
  const addUser = changed.methods.find((method) => method.name === 'permit.api.tenants.addUser');
  expect(addUser.factsProxy).toBe(true);
}, 20_000);

test('dynamic facade routing defaults cannot silently receive static route evidence', () => {
  const copy = sourceCopy();
  replace(
    join(copy, 'src/enforcement/enforcer.ts'),
    'defaults: { baseURL: `${this.config.pdp}/`, headers }',
    'defaults: Object.assign({}, { baseURL: `${this.config.pdp}/`, headers })',
  );
  expect(() => extractSdk(copy)).toThrow(/routing defaults must be a checked object literal/u);
}, 20_000);

test('changed facade destinations require an intentional contract review', () => {
  const copy = sourceCopy();
  replace(
    join(copy, 'src/enforcement/enforcer.ts'),
    'baseURL: `${this.config.pdp}/`',
    'baseURL: `${this.config.pdp}/changed/`',
  );
  const changed = evidence();
  changed.baseline.sdk = sdkSnapshot(changed.sdk);
  changed.sdk = extractSdk(copy);
  const report = coverageReport(changed);
  expect(report.integrity).toBe('FAIL');
  expect(report.failures.some((entry) => entry.path === '/sdk/transports/Enforcer.client')).toBe(
    true,
  );
}, 20_000);

test('exposes the two async copy operations directly with explicit source paths', () => {
  const report = coverageReport(evidence());
  for (const [name, generatedMethod, verb] of [
    ['copyAsync', 'copyEnvironmentAsync', 'POST'],
    ['getCopyResult', 'getCopyEnvironmentAsyncResult', 'GET'],
  ]) {
    const method = sdk.methods.find((entry) => entry.name === `permit.api.environments.${name}`);
    expect(method.factsProxy).toBe(false);
    expect(
      method.routes
        .filter((route) => !route.supporting)
        .map((route) => [route.generatedMethod, route.method]),
    ).toEqual([[`EnvironmentsApi.${generatedMethod}`, verb]]);
    const operation = report.operations.find((entry) =>
      entry.methods.some((candidate) => candidate.name === method.name),
    );
    expect(operation.coverage).toBe('exposed');
    expect(operation.decision.owner).toBe('PER-16951');
    expect(operation.decision.action).toBe('add');
  }
});
