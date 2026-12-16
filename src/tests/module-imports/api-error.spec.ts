import {
  compileStrictConsumer,
  STRICT_CONSUMER_TIMEOUT,
} from '#src/tests/module-imports/strict-consumer';

const consumer = `
declare const error: sdk.PermitApiError;
const code: string | undefined = error.errorCode;
const id: string | undefined = error.errorId;
const link: string | undefined = error.supportLink;
const title: string | undefined = error.title;
const info: unknown = error.additionalInfo;
const issues: readonly sdk.ApiValidationIssue[] = error.validationErrors ?? [];

// Code written for 3.0.0: an object of the error type with the members that 3.0.0 had.
const double: sdk.PermitApiError = {
  name: 'PermitApiError',
  message: 'not found',
  status: 404,
  code: 'ERR_BAD_REQUEST',
  originalError: error.originalError,
  formattedAxiosError: { message: 'not found', status: 404 },
  request: undefined,
  response: undefined,
};
void [code, id, link, title, info, issues, double];
`;

test(
  'strict ESM and CJS consumers read the API error details and keep their 3.0.0 doubles',
  () => compileStrictConsumer('API error', consumer),
  STRICT_CONSUMER_TIMEOUT,
);
