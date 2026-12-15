import { Permit } from 'permitio';

const permit = new Permit({ token: 'opaque-example' });
const api = permit.api;
export const users = (await api.users.list({ perPage: 30 })).data;
await api.roles.list();
await api.conditionSets.list({ type: 'userset', page: 1, perPage: 20 });
await api.conditionSetRules.list({ page: 1, perPage: 20 });
await api.users.get('user');
await api.tenants.get('tenant');
await api.tenants.list({ page: 1, perPage: 30 });
await api.roles.get('role');
await api.users.getAssignedRoles({ user: 'user', tenant: 'tenant' });
await api.resources.create({ key: 'document', name: 'Document', actions: { read: {} } });
await api.resources.update('document', { name: 'Document' });
await api.resources.delete('document');
await api.users.create({ key: 'user' });
export const user = (await api.users.sync({ key: 'user' })).user;
await api.users.update('user', { first_name: 'Updated' });
await api.users.delete('user');
await api.tenants.create({ key: 'tenant', name: 'Tenant' });
await api.tenants.update('tenant', { name: 'Tenant' });
await api.tenants.delete('tenant');
await api.roles.create({ key: 'reader', name: 'Reader', permissions: ['document:read'] });
await api.roles.update('reader', { name: 'Reader' });
await api.roles.delete('reader');
await api.users.assignRole({ user: 'user', role: 'reader', tenant: 'tenant' });
await api.users.unassignRole({ user: 'user', role: 'reader', tenant: 'tenant' });
await api.conditionSets.create({
  key: 'userset',
  name: 'Userset',
  type: 'userset',
  conditions: {},
});
await api.conditionSets.update('userset', { name: 'Userset' });
await api.conditionSets.delete('userset');
export const rules = [
  await api.conditionSetRules.create({
    user_set: 'userset',
    resource_set: 'resource-set',
    permission: 'document:read',
  }),
];
await api.conditionSetRules.delete({
  user_set: 'userset',
  resource_set: 'resource-set',
  permission: 'document:read',
});
