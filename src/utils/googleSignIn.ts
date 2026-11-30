import { getRedirectResult, signInWithPopup, signInWithRedirect, type UserCredential } from "firebase/auth";
import { auth, googleProvider, redirectDiag } from "../firebase/firebaseConfig";

// Login con Google compartido por la tienda (Mi cuenta / modal) y el panel.
//
// En celular vamos por redirección: en iPhone la ventana emergente se abre en otra pestaña o
// en otro contexto (app web, navegador de la app de Google) que no puede devolver la sesión.
// La redirección pasa por nuestro propio dominio (authDomain propio + proxy /__/auth en
// vercel.json), así Safari no bloquea el almacenamiento.

const GOOGLE_REDIRECT_FLAG = "elfaro:googleRedirectAt";

export const authErrorCode = (error: unknown): string =>
  (error as { code?: string })?.code || "desconocido";

const isMobileDevice = (): boolean =>
  /iPhone|iPad|iPod|Android/i.test(navigator.userAgent)
  // iPad con iPadOS se presenta como Mac: lo detectamos por la pantalla táctil.
  || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

export const startGoogleRedirect = async (): Promise<void> => {
  try { localStorage.setItem(GOOGLE_REDIRECT_FLAG, String(Date.now())); } catch { /* sin localStorage */ }
  try {
    await signInWithRedirect(auth, googleProvider);
  } catch (error) {
    try { localStorage.removeItem(GOOGLE_REDIRECT_FLAG); } catch { /* sin localStorage */ }
    throw error;
  }
};

/**
 * Inicia el login con Google. Devuelve la credencial si fue por ventana emergente, o null si
 * salió de la página por redirección (o el usuario cerró la ventana). Lanza error con código.
 */
export const signInWithGoogle = async (): Promise<UserCredential | null> => {
  if (isMobileDevice()) {
    await startGoogleRedirect();
    return null;
  }
  try {
    return await signInWithPopup(auth, googleProvider);
  } catch (error) {
    const code = authErrorCode(error);
    if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") return null;
    if (code === "auth/popup-blocked" || code === "auth/operation-not-supported-in-environment" || code === "auth/web-storage-unsupported") {
      await startGoogleRedirect();
      return null;
    }
    throw error;
  }
};

/**
 * Llamar al montar la pantalla de login. Si esta carga es la vuelta de Google, devuelve el
 * resultado o un mensaje de error con datos para diagnosticar (antes fallaba en silencio).
 */
export const checkGoogleRedirectReturn = async (): Promise<{ credential: UserCredential | null; errorMessage: string | null }> => {
  let startedAt = 0;
  try {
    startedAt = Number(localStorage.getItem(GOOGLE_REDIRECT_FLAG) || 0);
    localStorage.removeItem(GOOGLE_REDIRECT_FLAG);
  } catch { /* sin localStorage */ }
  const cameBack = startedAt > 0 && Date.now() - startedAt < 15 * 60 * 1000;
  let ref = "ninguno";
  try { if (document.referrer) { const u = new URL(document.referrer); ref = u.host + u.pathname; } } catch { ref = "?"; }

  try {
    const credential = await getRedirectResult(auth);
    if (credential || !cameBack) return { credential, errorMessage: null };
    await auth.authStateReady();
    if (auth.currentUser) return { credential: null, errorMessage: null };
    const secs = Math.round((Date.now() - startedAt) / 1000);
    return {
      credential: null,
      errorMessage: `Volviste de Google pero no llegó la sesión. Probá entrar con email. (diag: ss=${redirectDiag}; ref=${ref}; ${secs}s)`,
    };
  } catch (error) {
    console.error("Error al volver de Google:", error);
    return {
      credential: null,
      errorMessage: `Google no pudo completar el inicio de sesión (${authErrorCode(error)}). Probá entrar con email. (diag: ss=${redirectDiag}; ref=${ref})`,
    };
  }
};
