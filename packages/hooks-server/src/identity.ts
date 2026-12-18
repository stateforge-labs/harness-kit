import type { Identity } from "@stateforge-labs/harness-hooks";

export const IdentityHeader = {
  Uid: "x-eng-uid",
  User: "x-eng-user",
  Groups: "x-eng-groups",
  Locale: "x-eng-locale",
} as const;

const GROUPS_SEPARATOR = ",";
const SENDABLE_VALUE = /^[\x20-\x7E\x80-\xFF]+$/;
const sendable = (value: string | null): value is string => value !== null && SENDABLE_VALUE.test(value);

export function identityHeaders(identity: Identity): Record<string, string> {
  const headers: Record<string, string> = { [IdentityHeader.Uid]: identity.uid };
  if (sendable(identity.user)) headers[IdentityHeader.User] = identity.user;
  const groups = identity.groups.filter(sendable);
  if (groups.length > 0) headers[IdentityHeader.Groups] = groups.join(GROUPS_SEPARATOR);
  if (sendable(identity.locale)) headers[IdentityHeader.Locale] = identity.locale;
  return headers;
}
