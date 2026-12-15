import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// These individual properties are intentionally unconstrained in the pinned API spec.
// No entire model is exempt from the checks below.
const FREE_FORM = new Set([
  'audit-log-model.ts:input',
  'audit-log-model.ts:result',
  'audit-log-model.ts:context',
  'detailed-audit-log-model.ts:input',
  'detailed-audit-log-model.ts:result',
  'detailed-audit-log-model.ts:context',
  'error-details.ts:additional_info',
  'generic-engine-decision-log.ts:input',
  'generic-engine-decision-log.ts:result',
  'generic-engine-decision-log.ts:context',
  'jsonpatch-action.ts:value',
  'opaengine-decision-log.ts:input',
  'opaengine-decision-log.ts:result',
  'opalhttp-fetcher-config.ts:data',
  'validation-error.ts:input',
]);
// Models whose schema accepts undeclared properties, so an index signature is their real shape.
const OPEN_MODELS = new Set([
  'avpengine-decision-log.ts',
  'dummy-engine-model.ts',
  'opaengine-decision-log.ts',
  'opalabels.ts',
  'opametrics.ts',
]);
const EXPECTED = {
  'monthly-usage.ts:monthly_tenants': 'Array<string>',
  'role-create.ts:key': 'string',
  'group-assign-user.ts:tenant': 'string',
  'tenant-obj.ts:id': 'string',
  'user-obj.ts:id': 'string',
  'action-obj.ts:id': 'string',
};
// One field for each form of nullable schema, and each field that openapi-source.mjs adapts.
const PRODUCTION_EXPECTED = {
  'role-create.ts:extends': 'Array<string>|null',
  'resource-role-create.ts:extends': 'Array<string>|null',
  'role-read.ts:description': 'string|null',
  'role-read.ts:granted_to': 'DerivedRoleBlockRead|null',
  'role-assignment-detailed-read.ts:resource_instance': 'RoleAssignmentResourceInstance|null',
  'relationship-tuple-read.ts:subject_details': 'ResourceInstanceBlockRead|null',
  'proxy-config-read.ts:secret': 'ProxyConfigSecret|null',
  'resource-read.ts:roles': '{[key:string]:ResourceRoleRead}',
  'resource-create.ts:roles': '{[key:string]:RoleBlockEditable}|null',
  'resource-create.ts:relations': '{[key:string]:string}|null',
  'resource-replace.ts:roles': '{[key:string]:RoleBlockEditable}|null',
  'resource-replace.ts:relations': '{[key:string]:string}|null',
  'resource-update.ts:roles': '{[key:string]:RoleBlockEditable}|null',
  'resource-update.ts:relations': '{[key:string]:string}|null',
  'jsonpatch-action.ts:value': 'any',
};
const FIXTURE_EXPECTED = {
  'role-create.ts:extends': 'Array<string>',
  'resource-role-create.ts:extends': 'Array<string>',
  'codegen-probe.ts:nullable_string': 'string|null',
  'codegen-probe.ts:nullable_any_of': 'string|null',
  'codegen-probe.ts:nullable_ref': 'CodegenProbeInner|null',
  'codegen-probe.ts:nullable_array': 'Array<number>|null',
};

// The historical document describes a free-form object, the current one a free-form dictionary.
const FIXTURE_DATA_UNION = 'Array<JSONPatchAction>|Array<any>|object';

const OPTIONAL = {
  'monthly-usage.ts:monthly_tenants': true,
  'role-create.ts:key': false,
  'role-create.ts:extends': true,
  'resource-role-create.ts:extends': true,
  'group-assign-user.ts:tenant': false,
  'tenant-obj.ts:id': false,
  'user-obj.ts:id': false,
  'action-obj.ts:id': false,
};

// Every multi-branch alias that openapi/templates/modelAnyOf.mustache emits, compared exactly.
const UNIONS = {
  'audit-log-raw-data.ts':
    'AVPEngineDecisionLog|DummyEngineModel|GenericEngineDecisionLog|OPAEngineDecisionLog',
  'roles.ts': 'Array<ResourceRoleRead>|PaginatedResultResourceRoleRead',
  'roles1.ts': 'Array<RoleRead>|PaginatedResultRoleRead',
  'environment-object.ts': 'EnvironmentObj|{[key:string]:any}',
  'organization-object.ts': 'OrganizationObj|{[key:string]:any}',
  'pdp-config-object.ts': 'PdpConfigObj|{[key:string]:any}',
  'project-object.ts': 'ProjectObj|{[key:string]:any}',
  'data.ts': 'Array<JSONPatchAction>|Array<any>|{[key:string]:any}',
  'issuer.ts': 'Array<string>|string',
  'audience.ts': 'Array<string>|string',
  'location-inner.ts': 'number|string',
  'mapping-rules-value-inner-value.ts': 'number|string',
  'settings-value.ts': 'boolean|number|string',
  'response-get-all-data-v2-internal-opal-data-org-id-proj-id-env-id-get.ts':
    'DataGeneratorLibSchemasSchemaOpalDataFullData|PermitBackendSchemasSchemaOpalDataFullData',
  ['response-elements-create-user-v2-elements-proj-id-env-id-config-' +
  'elements-config-id-data-users-post.ts']: 'ElementsUserInviteRead|UserRead',
  'response-list-condition-sets-v2-schema-proj-id-env-id-condition-sets-get.ts':
    'Array<ConditionSetRead>|PaginatedResultConditionSetRead',
  'response-list-tenants-v2-facts-proj-id-env-id-tenants-get.ts':
    'Array<TenantRead>|PaginatedResultTenantRead',
  'response-list-relationship-tuples-v2-facts-proj-id-env-id-relationship-tuples-get.ts':
    'Array<RelationshipTupleRead>|PaginatedResultRelationshipTupleRead',
  'response-list-roles-v2-schema-proj-id-env-id-roles-get.ts':
    'Array<RoleRead>|PaginatedResultRoleRead',
  'response-list-group-v2-schema-proj-id-env-id-groups-get.ts':
    'Array<GroupRead>|PaginatedResultGroupRead',
  'response-list-resource-instances-v2-facts-proj-id-env-id-resource-instances-get.ts':
    'Array<ResourceInstanceRead>|PaginatedResultResourceInstanceRead',
  'response-list-resources-v2-schema-proj-id-env-id-resources-get.ts':
    'Array<ResourceRead>|PaginatedResultResourceRead',
  'response-list-elements-configs-v2-elements-proj-id-env-id-config-get.ts':
    'Array<ElementsConfigRead>|PaginatedResultElementsConfigRead',
  'response-list-role-assignments-v2-facts-proj-id-env-id-role-assignments-get.ts':
    'Array<RoleAssignmentDetailedRead>|Array<RoleAssignmentRead>|' +
    'PaginatedResultRoleAssignmentDetailedRead|PaginatedResultRoleAssignmentRead',
  'proxy-config-secret.ts': 'string|{[key:string]:string}',
  'callbacks-inner.ts': 'string|[string,OPALHttpFetcherConfig]',
};

/**
 * Checks generated models for lost names, nullability, requiredness and union branches.
 *
 * @param typesDir - Directory containing the generated model files.
 * @param files - Model file names to parse.
 * @param options - Set fixture for the historical fixture, which adds probes and skips unions.
 * @returns The number of property shape and requiredness checks performed.
 * @throws If a model is invalid TypeScript or any shape differs from its reviewed form.
 */
export async function assertModelShapes(typesDir, files, { fixture = false } = {}) {
  let ts;
  try {
    ({ default: ts } = await import('@permitio/compiler-tools'));
  } catch (cause) {
    throw new Error('Compiler API dependency unavailable; run pnpm install first.', { cause });
  }
  function containsAny(node) {
    if (!node) return false;
    if (node.kind === ts.SyntaxKind.AnyKeyword) return true;
    // A nested dictionary is legitimate free-form data, not a collapsed model.
    if (ts.isIndexSignatureDeclaration(node)) return false;
    return Boolean(ts.forEachChild(node, containsAny));
  }

  const properties = new Map();
  const optionalProperties = new Map();
  const aliases = new Map();
  const problems = [];
  const dataUnion = fixture ? FIXTURE_DATA_UNION : UNIONS['data.ts'];
  for (const file of files) {
    const source = ts.createSourceFile(
      file,
      readFileSync(join(typesDir, file), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    if (source.parseDiagnostics.length > 0) {
      throw new Error(`Invalid generated TypeScript in ${file}; inspect the generator output.`);
    }
    for (const declaration of source.statements) {
      if (ts.isTypeAliasDeclaration(declaration)) {
        aliases.set(
          file,
          declaration.type.getText(source).replaceAll(/\s+/gu, '').replace(/^\|/u, ''),
        );
      }
      // DataSourceEntryWithPollingInterval.data explicitly includes unconstrained array items.
      // Permit only its exact reviewed union, never a whole-model any exemption.
      if (
        ts.isTypeAliasDeclaration(declaration) &&
        containsAny(declaration.type) &&
        !(file === 'data.ts' && aliases.get(file) === dataUnion)
      ) {
        problems.push(`${file}: unexpected any in type alias ${declaration.name.text}`);
      }
      if (!ts.isInterfaceDeclaration(declaration)) continue;
      if (declaration.members.length === 0 && !declaration.heritageClauses?.length) {
        problems.push(`${file}: empty interface loses its schema`);
      }
      for (const member of declaration.members) {
        if (
          ts.isIndexSignatureDeclaration(member) &&
          containsAny(member.type) &&
          (fixture || !OPEN_MODELS.has(file))
        ) {
          problems.push(`${file}: unexpected top-level any index signature`);
        }
        if (!ts.isPropertySignature(member)) continue;
        const key = `${file}:${member.name.text}`;
        properties.set(key, member.type?.getText(source).replaceAll(/\s+/gu, ''));
        optionalProperties.set(key, Boolean(member.questionToken));
        if ((!member.type || containsAny(member.type)) && !FREE_FORM.has(key)) {
          problems.push(`${key}: unexpected any (named type lost)`);
        }
      }
    }
  }
  let shapes = 0;
  const expectations = { ...EXPECTED, ...(fixture ? FIXTURE_EXPECTED : PRODUCTION_EXPECTED) };
  for (const [key, expected] of Object.entries(expectations)) {
    shapes += 1;
    if (properties.get(key) !== expected) {
      problems.push(`${key}: expected ${expected}, got ${properties.get(key) ?? 'missing'}`);
    }
  }
  for (const [key, optional] of Object.entries(OPTIONAL)) {
    if (optionalProperties.get(key) !== optional) {
      problems.push(`${key}: expected ${optional ? 'optional' : 'required'} field`);
    }
  }
  if (!fixture) {
    for (const [file, expected] of Object.entries(UNIONS)) {
      const actual = aliases.get(file);
      if (actual !== expected) {
        problems.push(`${file}: expected union ${expected}, got ${actual ?? 'missing'}`);
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `${problems.length} type-shape regression(s):\n  ${problems.slice(0, 12).join('\n  ')}\n` +
        'Inspect the fixture and models before changing the generator pin or expectations.',
    );
  }
  return { shapes, requiredness: Object.keys(OPTIONAL).length };
}
