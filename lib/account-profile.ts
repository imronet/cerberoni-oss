export const AVATAR_BUCKET = "avatars";
export const AVATAR_MAX_BYTES = 131_072;
export const AVATAR_MAX_SIDE = 256;
export const PROFILE_NAME_LIMIT = 64;

export type AccountProfile = { displayName: string | null; avatarPath: string | null; avatarSrc: string | null };
export const emptyProfile: AccountProfile = { displayName: null, avatarPath: null, avatarSrc: null };

export function displayName(value: string): string | null {
  const name = value.replace(/^ +| +$/g, "");
  if (Array.from(name).length > PROFILE_NAME_LIMIT || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)) {
    throw new Error("Invalid display name");
  }
  return name || null;
}

export function avatarPath(uid: string) {
  return `${uid}/avatar.webp`;
}

export function profileInitials(name?: string | null, email?: string) {
  return (name?.match(/[\p{L}\p{N}]/u)?.[0] ?? email?.match(/[\p{L}\p{N}]/u)?.[0] ?? "H").toUpperCase();
}
