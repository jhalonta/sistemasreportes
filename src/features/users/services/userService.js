import { firestore, app, auth, firebaseConfig } from '@/firebase';
import { initializeApp, deleteApp } from 'firebase/app';
import {
  getAuth,
  createUserWithEmailAndPassword,
  updateProfile,
  signOut,
  deleteUser as deleteAuthUser,
  sendPasswordResetEmail
} from 'firebase/auth';
import { getFunctions, httpsCallable } from 'firebase/functions';
import {
  doc,
  getDoc,
  setDoc,
  deleteDoc,
  collection,
  getDocs,
  query,
  where,
  serverTimestamp
} from 'firebase/firestore';

const COLLECTION_NAME = 'users';
const functions = getFunctions(app, 'us-central1');

const mapAuthError = (error) => {
  switch (error?.code) {
    case 'auth/email-already-in-use':
      return new Error('Este correo electrónico ya está registrado en el sistema.');
    case 'auth/invalid-email':
      return new Error('El formato del correo electrónico no es válido.');
    case 'auth/weak-password':
      return new Error('La contraseña debe tener al menos 6 caracteres.');
    case 'auth/operation-not-allowed':
      return new Error('El registro con correo y contraseña no está habilitado en Firebase Auth.');
    case 'permission-denied':
      return new Error('Permiso denegado en Firestore. Verifica las reglas de seguridad.');
    default:
      return error instanceof Error ? error : new Error('Error al procesar la solicitud.');
  }
};

const isCallableUnavailable = (error) => {
  const code = error?.code || '';
  return (
    code === 'functions/internal' ||
    code === 'functions/not-found' ||
    code === 'functions/unavailable' ||
    code === 'functions/unimplemented'
  );
};

export const userService = {
  /**
   * Crea una cuenta de usuario en Firebase Auth (instancia secundaria para no cerrar
   * la sesión actual del administrador) y guarda su perfil en Firestore.
   */
  createUserAccount: async (email, password, role, extraData = {}) => {
    const cleanEmail = email.trim().toLowerCase();

    // Validación previa para evitar cuentas duplicadas de un mismo técnico
    if (extraData.technicianId) {
      const q = query(
        collection(firestore, COLLECTION_NAME),
        where('technicianId', '==', extraData.technicianId)
      );
      const existing = await getDocs(q);
      if (!existing.empty) {
        throw new Error('Este técnico ya tiene una cuenta de usuario asignada.');
      }
    }

    const secondaryAppName = `secondary-auth-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const secondaryApp = initializeApp(firebaseConfig, secondaryAppName);
    const secondaryAuth = getAuth(secondaryApp);
    let createdAuthUser = null;

    try {
      const credential = await createUserWithEmailAndPassword(
        secondaryAuth,
        cleanEmail,
        password
      );
      createdAuthUser = credential.user;

      if (extraData.fullName) {
        await updateProfile(createdAuthUser, { displayName: extraData.fullName });
      }

      await setDoc(doc(firestore, COLLECTION_NAME, createdAuthUser.uid), {
        email: cleanEmail,
        role,
        active: true,
        ...extraData,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });

      return createdAuthUser.uid;
    } catch (error) {
      // Si se creó en Auth pero falló el guardado en Firestore, revertimos Auth
      if (createdAuthUser) {
        try {
          await deleteAuthUser(createdAuthUser);
        } catch (rollbackErr) {
          console.error('Error al revertir usuario en Auth:', rollbackErr);
        }
      }
      console.error('Error en createUserAccount:', error);
      throw mapAuthError(error);
    } finally {
      try {
        await signOut(secondaryAuth);
      } catch {
        // Ignorar si no hubo sesión iniciada en la instancia secundaria
      }
      await deleteApp(secondaryApp);
    }
  },

  /**
   * Lista todos los usuarios de la colección Firestore
   */
  listUsers: async () => {
    try {
      const snapshot = await getDocs(collection(firestore, COLLECTION_NAME));
      return snapshot.docs.map(doc => ({ uid: doc.id, ...doc.data() }));
    } catch (error) {
      console.error('Error al listar usuarios:', error);
      throw error;
    }
  },

  /**
   * Actualiza datos de usuario. Los cambios de perfil/estado se aplican directo en
   * Firestore; cambiar la contraseña de otro usuario usa Cloud Functions si están desplegadas.
   */
  updateUser: async (uid, data) => {
    try {
      if (data.password) {
        try {
          const updateUserAuth = httpsCallable(functions, 'updateUserAuth');
          await updateUserAuth({ uid, data });
          return;
        } catch (fnError) {
          if (isCallableUnavailable(fnError)) {
            throw new Error(
              'Cambiar la contraseña de otro usuario requiere tener las Cloud Functions desplegadas en Firebase (plan Blaze).'
            );
          }
          throw fnError;
        }
      }

      const firestoreData = { ...data };
      delete firestoreData.password;

      if (Object.keys(firestoreData).length > 0) {
        await setDoc(
          doc(firestore, COLLECTION_NAME, uid),
          {
            ...firestoreData,
            updatedAt: serverTimestamp()
          },
          { merge: true }
        );
      }
    } catch (error) {
      console.error('Error en updateUser:', error);
      throw mapAuthError(error);
    }
  },

  /**
   * Envía un correo oficial de restablecimiento de contraseña vía Firebase Auth
   */
  sendPasswordReset: async (email) => {
    try {
      await sendPasswordResetEmail(auth, email);
    } catch (error) {
      console.error('Error en sendPasswordReset:', error);
      throw mapAuthError(error);
    }
  },

  /**
   * Elimina el acceso del usuario. Usa Cloud Function si está desplegada;
   * si no, elimina el documento de perfil en Firestore para revocar el acceso.
   */
  deleteUser: async (uid) => {
    try {
      try {
        const deleteUserAuth = httpsCallable(functions, 'deleteUserAuth');
        await deleteUserAuth({ uid });
      } catch (fnError) {
        if (!isCallableUnavailable(fnError)) {
          throw fnError;
        }
        await deleteDoc(doc(firestore, COLLECTION_NAME, uid));
      }
    } catch (error) {
      console.error('Error en deleteUser:', error);
      throw mapAuthError(error);
    }
  },

  /**
   * Obtiene el perfil de un usuario por su UID
   */
  getUserProfile: async (uid) => {
    try {
      const docRef = doc(firestore, COLLECTION_NAME, uid);
      const snapshot = await getDoc(docRef);
      return snapshot.exists() ? snapshot.data() : null;
    } catch (error) {
      console.error('Error al obtener perfil:', error);
      throw error;
    }
  }
};
