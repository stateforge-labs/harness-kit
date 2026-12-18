import type { Identity } from "@stateforge-labs/harness-hooks";

export const IdentityHeader = {
  Uid: "x-eng-uid",
  User: "x-eng-user",
  Groups: "x-eng-groups",
  Locale: "x-eng-locale",
} as const;

const GROUPS_SEPARATOR = ",";

export function identityHeaders(identity: Identity): Record<string, string> {
  const headers: Record<string, string> = { [IdentityHeader.Uid]: identity.uid };
  if (identity.user !== null) headers[IdentityHeader.User] = identity.user;
  if (identity.groups.length > 0) headers[IdentityHeader.Groups] = identity.groups.join(GROUPS_SEPARATOR);
  if (identity.locale !== null) headers[IdentityHeader.Locale] = identity.locale;
  return headers;
}
