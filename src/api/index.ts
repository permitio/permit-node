export {
  type IPagination,
  type IPaginationExtended,
  type ReturnPaginationType,
} from '#src/api/base';
export * from '#src/api/condition-set-rules';
export * from '#src/api/condition-sets';
export * from '#src/api/environments';
export * from '#src/api/projects';
export * from '#src/api/resource-action-groups';
export * from '#src/api/resource-actions';
export * from '#src/api/resource-attributes';
export * from '#src/api/resources';
export * from '#src/api/role-assignments';
export * from '#src/api/roles';
export * from '#src/api/tenants';
export * from '#src/api/users';
export * from '#src/api/api-client';
export * from '#src/api/elements';

// The client classes of these modules stay internal; `permit.api` types them as their interfaces.
export {
  type APIKeyCreate,
  type APIKeyRead,
  type APIKeyScopeRead,
  type IApiKeysApi,
  type IListApiKeys,
  type PaginatedResultAPIKeyRead,
} from '#src/api/api-keys';
export {
  BillingTierType,
  type IListOrganizations,
  type IOrganizationsApi,
  type OrganizationCreate,
  type OrganizationRead,
  type OrganizationReadWithAPIKey,
  type UsageLimits,
} from '#src/api/organizations';
export { type IListMembers, type IMembersApi } from '#src/api/members';
export {
  type GroupAddRole,
  type GroupAssignment,
  type GroupAssignUser,
  type GroupCreate,
  type GroupRead,
  type GroupReadSchema,
  type IGroupsApi,
  type IListGroups,
  type PaginatedResultGroupReadSchema,
} from '#src/api/groups';
export {
  type IEnvironmentPdpDataRefreshRequest,
  type IPdpDataRefreshOptions,
  type IPdpsApi,
  type PDPDataRefreshResponse,
} from '#src/api/pdps';
export {
  AuthMechanism,
  type IProxyConfigsApi,
  type MappingRule,
  MappingRuleHttpMethod,
  type MappingRuleUpdate,
  MappingRuleUrlTypeEnum,
  type ProxyConfigCreate,
  type ProxyConfigRead,
  type ProxyConfigSecret,
  type ProxyConfigUpdate,
} from '#src/api/proxy-configs';
export {
  type AuditLogModel,
  AuditLogQueryType,
  type AuditLogRawData,
  AuditLogSortKey,
  type AVPEngineDecisionLog,
  type DetailedAuditLogModel,
  type DummyEngineModel,
  type GenericEngineDecisionLog,
  type IAuditLogsApi,
  type IListAuditLogs,
  type LimitedPaginatedResultAuditLogModel,
  type OPAEngineDecisionLog,
} from '#src/api/audit-logs';
export {
  type IListRelationshipTuples,
  type IRelationshipTuplesApi,
  type PaginatedResultRelationshipTupleDetailedRead,
  type RelationshipTupleCreate,
  type RelationshipTupleDelete,
  type RelationshipTupleDetailedRead,
  type RelationshipTupleRead,
} from '#src/api/relationship-tuples';
export {
  type IListResourceInstanceDetailedParams,
  type IListResourceInstanceParams,
  type IResourceInstancesApi,
  type PaginatedResultResourceInstanceDetailedRead,
  type ResourceInstanceCreate,
  type ResourceInstanceDetailedRead,
  type ResourceInstanceRead,
  type ResourceInstanceUpdate,
} from '#src/api/resource-instances';
export {
  type IListRelations,
  type IResourceRelationsApi,
  type RelationCreate,
  type RelationRead,
} from '#src/api/resource-relations';
export {
  type DerivedRoleRuleCreate,
  type DerivedRoleRuleDelete,
  type DerivedRoleRuleRead,
  type IListResourceRoles,
  type IResourceRolesApi,
  type ResourceRoleCreate,
  type ResourceRoleRead,
  type ResourceRoleUpdate,
  type RoleDerivationSettings,
} from '#src/api/resource-roles';
export {
  type ElementsUserInviteApprove,
  type ElementsUserInviteCreate,
  type ElementsUserInviteRead,
  type ElementsUserInviteUpdate,
  type IListUserInvites,
  type IUserInvitesApi,
  type PaginatedResultElementsUserInviteRead,
  type UserInviteApprovalRead,
  UserInviteStatus,
} from '#src/api/user-invites';
export { type IUserAttributesApi } from '#src/api/user-attributes';
export {
  type AccessRequestApproved,
  type AccessRequestCanceled,
  type AccessRequestCreateDetails,
  type AccessRequestDenied,
  type AccessRequestDetails,
  type AccessRequestList,
  type AccessRequestRead,
  type AccessRequestReview,
  type AccessRequestReviewDeny,
  type AccessRequestUserCreate,
  type IAccessRequestScope,
  type IAccessRequestsApi,
  type IListAccessRequests,
  type PaginatedResultAccessRequestList,
  RequestStatus,
  RequestType,
} from '#src/api/access-requests';
export {
  type IElementsAccessRequestsApi,
  type IElementsOperationApprovalsApi,
  type IElementsScope,
  type IListElementsAccessRequests,
  type IListOperationApprovals,
  type OperationApprovalApproved,
  type OperationApprovalCanceled,
  type OperationApprovalCreateDetails,
  type OperationApprovalDenied,
  type OperationApprovalDetails,
  type OperationApprovalList,
  type OperationApprovalRead,
  type OperationApprovalReview,
  type OperationApprovalUserCreate,
  type PaginatedResultOperationApprovalList,
} from '#src/api/elements-requests';

// referenced by other exports
export {
  MemberAccessLevel,
  type OrgMemberRead,
  MemberAccessObj,
  APIKeyOwnerType,
  type ParentId,
  type ResourceId,
  type ConditionSetRenderIssueRead,
  ConditionSetType,
  EnvironmentCopyConflictStrategy,
  type EnvironmentCopyScope,
  type EnvironmentCopyScopeFilters,
  type EnvironmentCopyTarget,
  AttributeType,
  type UserInTenant,
  type UserRole,
  type ActionBlockEditable,
  ApiErrorCode,
  AuditLogEngine,
  type AttributeBlockEditable,
  type ActionBlockRead,
  type AttributeBlockRead,
  type DerivedRoleBlockEdit,
  type DerivedRoleBlockRead,
  type EnvironmentStatistics,
  type IdentityRead,
  type InviteRead,
  InviteStatus,
  type JwksConfig,
  type JwksObj,
  OnboardingStep,
  type OPAMetrics,
  type OrgMemberGrant,
  type OrgMemberReadWithGrants,
  type PDPConfigRead,
  type RelationBlockRead,
  type RelationshipTupleBlockRead,
  RenderIssueCode,
  type ResourceInstanceBlockRead,
  type RoleAssignmentResourceInstance,
  type RoleAssignmentRole,
  type RoleAssignmentTenant,
  type RoleAssignmentUser,
  type RoleBlockEditable,
  SearchOperator,
  type StrippedRelationBlockRead,
  type TenantBlockRead,
  type UserResourceInstanceRole,
  type UserRoleCreate,
  UserStatus,
} from '#src/openapi/types/index';
