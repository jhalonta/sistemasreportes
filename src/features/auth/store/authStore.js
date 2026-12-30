import { defineStore } from 'pinia';
import { ref } from 'vue';
import { authService } from '../services/authService';
import { userService } from '@/features/users/services/userService';

export const useAuthStore = defineStore('auth', () => {
  const user = ref(null);
  const userProfile = ref(null);
  const loading = ref(true);
  const error = ref(null);
  
  // Initialize auth state listener
  authService.onAuthStateChanged(async (currentUser) => {
    if (currentUser) {
      try {
        const profile = await userService.getUserProfile(currentUser.uid);
        if (!profile || profile.active === false) {
          user.value = null;
          userProfile.value = null;
          error.value = 'Tu cuenta ha sido deshabilitada o no tiene acceso activo.';
          await authService.logout();
        } else {
          user.value = currentUser;
          userProfile.value = profile;
        }
      } catch (err) {
        console.error('Error fetching user profile:', err);
        user.value = currentUser;
      }
    } else {
      user.value = null;
      userProfile.value = null;
    }
    loading.value = false;
  });

  const login = async (email, password) => {
    loading.value = true;
    error.value = null;
    try {
      const credential = await authService.login(email, password);
      const profile = await userService.getUserProfile(credential.user.uid);
      if (!profile || profile.active === false) {
        await authService.logout();
        const accessErr = new Error('Tu cuenta está deshabilitada o sin acceso activo.');
        accessErr.code = 'auth/account-disabled';
        throw accessErr;
      }
      user.value = credential.user;
      userProfile.value = profile;
    } catch (err) {
      console.error('Error logging in:', err);
      // User friendly error messages
      if (err.code === 'auth/account-disabled') {
        error.value = err.message;
      } else if (err.code === 'auth/invalid-credential' || err.code === 'auth/wrong-password' || err.code === 'auth/user-not-found') {
        error.value = 'Correo electrónico o contraseña incorrectos.';
      } else {
        error.value = 'Ocurrió un error al intentar iniciar sesión. Por favor, intente de nuevo.';
      }
      throw err;
    } finally {
      loading.value = false;
    }
  };

  const logout = async () => {
    loading.value = true;
    error.value = null;
    try {
      await authService.logout();
    } catch (err) {
      console.error('Error logging out:', err);
      error.value = 'Error al cerrar sesión.';
    } finally {
      loading.value = false;
    }
  };

  return {
    user,
    userProfile,
    loading,
    error,
    login,
    logout
  };
});
