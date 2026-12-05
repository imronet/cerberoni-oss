"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import {
  AVATAR_BUCKET,
  AVATAR_MAX_BYTES,
  AVATAR_MAX_SIDE,
  PROFILE_NAME_LIMIT,
  avatarPath,
  displayName,
  emptyProfile,
  profileInitials,
  type AccountProfile,
} from "@/lib/account-profile";
import { getSupabase } from "@/lib/supabase";
import { useI18n } from "./i18n-provider";

export function useAccountProfile(userId: string) {
  const [loaded, setLoaded] = useState<{ uid: string; profile: AccountProfile }>();
  const revision = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++revision.current;
    const db = getSupabase();
    const { data, error } = await db.rpc("my_account_profile");
    if (error) throw error;
    const path = data?.avatar_url === avatarPath(userId) ? avatarPath(userId) : null;
    const signed = path ? await db.storage.from(AVATAR_BUCKET).createSignedUrl(path, 3600) : null;
    if (request === revision.current) {
      setLoaded({
        uid: userId,
        profile: {
          displayName: typeof data?.display_name === "string" ? data.display_name : null,
          avatarPath: path,
          avatarSrc: signed?.data?.signedUrl ?? null,
        },
      });
    }
  }, [userId]);

  useEffect(() => {
    function update() {
      void refresh().catch(() => {});
    }
    function onVisible() {
      if (document.visibilityState === "visible") update();
    }
    update();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      revision.current++;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);
  return { profile: loaded?.uid === userId ? loaded.profile : emptyProfile, ready: loaded?.uid === userId, refresh };
}

export function AccountAvatar({
  name,
  email,
  src,
  className,
}: {
  name?: string | null;
  email?: string;
  src?: string | null;
  className?: string;
}) {
  const [broken, setBroken] = useState<string>();
  return (
    <span className={className ? `avatar ${className}` : "avatar"} aria-hidden="true">
      {src && src !== broken ? (
        <img src={src} alt="" referrerPolicy="no-referrer" onError={() => setBroken(src)} />
      ) : (
        profileInitials(name, email)
      )}
    </span>
  );
}

async function compressAvatar(file: File) {
  if (file.size > 8 * 1024 * 1024 || !["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
    throw new Error("Invalid avatar input");
  }
  // Decode a local file and export pixels to strip embedded metadata.
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, AVATAR_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas unavailable");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.85, 0.65, 0.45]) {
      const image = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", quality));
      if (image?.type === "image/webp" && image.size <= AVATAR_MAX_BYTES) return image;
    }
    throw new Error("WebP export unavailable");
  } finally {
    bitmap.close();
  }
}

export function AccountProfileEditor({
  userId,
  email,
  profile,
  ready,
  refresh,
}: {
  userId: string;
  email?: string;
  profile: AccountProfile;
  ready: boolean;
  refresh: () => Promise<void>;
}) {
  const { t } = useI18n();
  const copy = t.profile;
  const nameInputId = useId();
  const nameHintId = useId();
  const avatarInputId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(profile.displayName ?? "");
  const [file, setFile] = useState<File>();
  const [remove, setRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [failed, setFailed] = useState(false);

  const previewUrl = useMemo(() => (file ? URL.createObjectURL(file) : null), [file]);
  useEffect(() => {
    if (!previewUrl) return;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  const effectiveAvatarSrc = previewUrl ?? (remove ? null : profile.avatarSrc);
  const canRemovePhoto = Boolean(file || (!remove && profile.avatarPath));

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !ready) return;
    setBusy(true);
    setFailed(false);
    setFeedback("");
    let failure: string = copy.saveError;
    try {
      failure = copy.invalidName;
      const normalized = displayName(name);
      failure = copy.invalidAvatar;
      const image = file ? await compressAvatar(file) : null;
      failure = copy.saveError;
      const db = getSupabase();
      const storage = db.storage.from(AVATAR_BUCKET);
      const path = avatarPath(userId);
      if (image) {
        const { error } = await storage.upload(path, image, {
          contentType: "image/webp",
          upsert: true,
          cacheControl: "0",
        });
        if (error) throw error;
      }
      const { error } = await db.rpc("save_my_account_profile", {
        p_display_name: normalized,
        p_has_avatar: Boolean(image || (!remove && profile.avatarPath)),
      });
      if (error) throw error;
      await refresh();
      if (remove && !image && profile.avatarPath) {
        const { error: deleteError } = await storage.remove([path]);
        if (deleteError) throw deleteError;
      }
      if (fileInputRef.current) fileInputRef.current.value = "";
      setFile(undefined);
      setRemove(false);
      setFeedback(copy.saved);
    } catch {
      setFailed(true);
      setFeedback(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card profile-editor" onSubmit={save}>
      <div className="profile-header">
        <div>
          <h2>{t.settings.accountTitle}</h2>
          <p className="muted account-email">{email}</p>
        </div>
      </div>

      <div className="profile-avatar-section">
        <AccountAvatar
          className="avatar-lg"
          name={name.trim() || profile.displayName}
          email={email}
          src={effectiveAvatarSrc}
        />
        <div className="profile-avatar-controls">
          <div className="profile-avatar-buttons">
            <input
              ref={fileInputRef}
              id={avatarInputId}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="sr-only"
              disabled={busy || !ready}
              onChange={(event) => {
                const picked = event.target.files?.[0];
                if (picked) {
                  setFile(picked);
                  setRemove(false);
                  setFeedback("");
                }
              }}
            />
            <button
              type="button"
              className="secondary compact"
              disabled={busy || !ready}
              onClick={() => fileInputRef.current?.click()}
            >
              {copy.changeAvatar}
            </button>
            {canRemovePhoto && (
              <button
                type="button"
                className="ghost danger-text compact"
                disabled={busy || !ready}
                onClick={() => {
                  if (fileInputRef.current) fileInputRef.current.value = "";
                  if (file) {
                    setFile(undefined);
                  } else {
                    setRemove(true);
                  }
                  setFeedback("");
                }}
              >
                {copy.removeAvatar}
              </button>
            )}
          </div>
          <small className="muted profile-hint">
            {remove && !file ? copy.avatarRemovedHint : file ? file.name : copy.avatarHint}
          </small>
        </div>
      </div>

      <div className="profile-field">
        <label htmlFor={nameInputId}>{copy.displayName}</label>
        <input
          id={nameInputId}
          aria-describedby={nameHintId}
          maxLength={PROFILE_NAME_LIMIT}
          value={name}
          onChange={(event) => setName(event.target.value)}
          disabled={busy || !ready}
        />
        <small id={nameHintId} className="muted profile-hint">
          {copy.nameLimit.replace("{count}", String(PROFILE_NAME_LIMIT))}
        </small>
      </div>

      <div className="profile-footer">
        <div className="profile-feedback-slot">
          {feedback && (
            <p role={failed ? "alert" : "status"} className={failed ? "error" : "muted"}>
              {feedback}
            </p>
          )}
        </div>
        <div className="profile-actions">
          {!ready && (
            <button
              type="button"
              className="secondary compact"
              onClick={() => {
                void refresh().catch(() => {
                  setFailed(true);
                  setFeedback(copy.saveError);
                });
              }}
            >
              {t.common.retry}
            </button>
          )}
          <button type="submit" className="compact" disabled={!ready || busy}>
            {busy ? t.common.saving : copy.save}
          </button>
        </div>
      </div>
    </form>
  );
}
