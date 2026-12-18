export const GRANT_TYPE = "client_credentials";
export const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
export const DEFAULT_TOKEN_SCOPE = "openid ohs-caller";
export const BEARER_PREFIX = "Bearer ";
export const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
export const TOKEN_REFRESH_MARGIN_S = 60;
export const TOKEN_MAX_BODY_BYTES = 64 * 1024;
export const MS_PER_SECOND = 1000;
export const HTTP_OK = 200;
export const JWT_PARTS = 3;
export const JWT_PAYLOAD_INDEX = 1;
export const TOKEN_FETCH_REDIRECT = "error";

export const FormField = {
  GrantType: "grant_type",
  ClientId: "client_id",
  AssertionType: "client_assertion_type",
  Assertion: "client_assertion",
  Scope: "scope",
} as const;

export const AuthMessage = {
  AssertionUnreadable: "token request failed: the assertion file cannot be read",
  AssertionEmpty: "token request failed: the assertion file is empty",
  Status: (status: number) => `token request failed: HTTP ${status}`,
  Network: "token request failed: the token endpoint cannot be reached",
  Invalid: "token request failed: the answer has no access token",
  NoExpiry: "token request failed: the access token has no expiry",
  TooLarge: "token request failed: the answer is larger than the cap",
} as const;
