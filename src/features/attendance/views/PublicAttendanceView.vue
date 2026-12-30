<script setup>
import { ref, onMounted, onUnmounted, computed, nextTick, watch } from 'vue';
import { useRoute } from 'vue-router';
import logoFull from '@/assets/logo-andes-peru.png';
import { usePersonalStore } from '../../personal/store/personalStore';
import { useAttendanceStore } from '../store/attendanceStore';
import { useLocationStore } from '../../locations/store/locationStore';
import { attendanceService } from '../services/attendanceService';
import {
  syncServerTime,
  getSyncedNow,
  getLimaParts,
  getDeviceClockDriftMinutes
} from '@/lib/serverTime';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { toast } from 'vue-sonner';
import {
  Fingerprint, Clock, CheckCircle2, ChevronRight, User, AlertCircle, RefreshCw, LogOut, LogIn, ArrowLeft, Camera, MapPin, Check, Building2
} from 'lucide-vue-next';

const route = useRoute();
const personalStore = usePersonalStore();
const attendanceStore = useAttendanceStore();
const locationStore = useLocationStore();

const step = ref(1); // 1: ID, 2: Actions, 3: Success
const selectedSedeId = ref('');
const selectedTechId = ref('');
const locationsBlocked = ref(false);
const dniInput = ref('');
const dbError = ref('');
const verifiedTech = ref(null);
const todayRecord = ref(null);
const loading = ref(false);

const currentTime = ref('');
const currentDate = ref('');
const serverNow = ref(new Date());
const clockDriftWarning = ref(false);
let clockTimer = null;

// Countdown for success screen auto-reset
const countdown = ref(5);
let countdownTimer = null;
const successMessage = ref('');
const successTime = ref('');
const successType = ref(''); // 'entrada' | 'salida'

// Camera state refs
const videoRef = ref(null);
const canvasRef = ref(null);
const mediaStream = ref(null);
const isCameraReady = ref(false);
const cameraError = ref('');

// Geolocation state refs
const userCoordinates = ref(null);
const geolocationError = ref('');
const distanceToOffice = ref(null);
const checkingLocation = ref(false);
const officeGeocerca = ref(null);

// Official Peru date YYYY-MM-DD (from synced server time, not phone clock)
const getLocalDateString = () => {
  return getLimaParts(getSyncedNow()).dateString;
};

const lockedSedeParam = computed(() => {
  const param = route.params.sedeId || route.query.sede || '';
  return String(param).trim();
});

const isSedeLocked = computed(() => !!lockedSedeParam.value);

const availableLocations = computed(() => {
  return [...locationStore.locations]
    .filter(loc => loc.estado !== 'inactiva')
    .sort((a, b) => (a.nombre || '').localeCompare(b.nombre || ''));
});

const resolvedLocation = computed(() => {
  const target = isSedeLocked.value ? lockedSedeParam.value : selectedSedeId.value;
  if (!target) return null;
  const lower = target.toLowerCase();
  return locationStore.locations.find(
    loc => loc.id === target || (loc.codigo && loc.codigo.toLowerCase() === lower)
  ) || null;
});

const effectiveLocationId = computed(() => {
  if (isSedeLocked.value) {
    return resolvedLocation.value?.id || lockedSedeParam.value;
  }
  return selectedSedeId.value;
});

const activeTechnicians = computed(() => {
  if (!effectiveLocationId.value) return [];
  return personalStore.technicians
    .filter(t => t.active && t.locationId === effectiveLocationId.value)
    .sort((a, b) => (a.fullName || '').localeCompare(b.fullName || ''));
});

watch(selectedSedeId, () => {
  selectedTechId.value = '';
});

const isCheckoutDisabled = computed(() => {
  const lima = getLimaParts(serverNow.value);
  if (lima.dayOfWeek === 6) {
    // Sábado: límite 16:00 (4:00 PM) hora oficial Perú
    return lima.hours < 8 || lima.hours >= 16;
  } else {
    // Lunes a Viernes: límite 18:30 (6:30 PM) hora oficial Perú
    return lima.hours < 8 || lima.hours > 18 || (lima.hours === 18 && lima.minutes >= 30);
  }
});

const checkoutDisabledReason = computed(() => {
  const lima = getLimaParts(serverNow.value);
  const limitStr = lima.dayOfWeek === 6 ? '16:00' : '18:30';
  
  if (lima.hours < 8) {
    return 'El registro de salida estará disponible a partir de las 08:00 am.';
  } else {
    return `La marcación de salida cerró a las ${limitStr}. Contacte al administrador.`;
  }
});

const isBeforeCheckInStart = computed(() => {
  const lima = getLimaParts(serverNow.value);
  return lima.hours < 7 || (lima.hours === 7 && lima.minutes < 30);
});

const isAfterCheckInEnd = computed(() => {
  const lima = getLimaParts(serverNow.value);
  return lima.hours >= 9;
});

const updateClock = () => {
  const now = getSyncedNow();
  serverNow.value = now;
  const lima = getLimaParts(now);
  currentTime.value = lima.displayTime;
  currentDate.value = lima.displayDate;
};

onMounted(async () => {
  loading.value = true;
  dbError.value = '';
  locationsBlocked.value = false;
  try {
    const [, locResult] = await Promise.allSettled([
      personalStore.fetchTechnicians(),
      locationStore.fetchLocations(),
      syncServerTime()
    ]);
    clockDriftWarning.value = Math.abs(getDeviceClockDriftMinutes()) >= 3;
    if (locResult.status === 'rejected' || locationStore.error) {
      locationsBlocked.value = true;
    }
    if (personalStore.error) {
      dbError.value = personalStore.error;
      toast.error(personalStore.error);
    }
  } catch (err) {
    dbError.value = 'Error de conexión con el servidor de base de datos.';
    toast.error(dbError.value);
  } finally {
    loading.value = false;
  }
  
  updateClock();
  clockTimer = setInterval(updateClock, 1000);
});

onUnmounted(() => {
  if (clockTimer) clearInterval(clockTimer);
  if (countdownTimer) clearInterval(countdownTimer);
  stopCamera();
});

// CAMERA FUNCTIONS
const startCamera = async () => {
  cameraError.value = '';
  isCameraReady.value = false;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: 320, height: 240 }
    });
    mediaStream.value = stream;
    await nextTick();
    if (videoRef.value) {
      videoRef.value.srcObject = stream;
      videoRef.value.onloadedmetadata = () => {
        isCameraReady.value = true;
      };
    }
  } catch (err) {
    console.error("Error accessing camera:", err);
    cameraError.value = 'No se pudo acceder a la cámara frontal. Active la cámara para marcar.';
    toast.error(cameraError.value);
  }
};

const stopCamera = () => {
  if (mediaStream.value) {
    mediaStream.value.getTracks().forEach(track => track.stop());
    mediaStream.value = null;
    isCameraReady.value = false;
  }
};

const captureSelfie = () => {
  if (!videoRef.value || !canvasRef.value) return null;
  const video = videoRef.value;
  const canvas = canvasRef.value;
  canvas.width = 480;
  canvas.height = 360;
  const ctx = canvas.getContext('2d');
  
  // Mirror horizontally for natural selfie view
  ctx.translate(canvas.width, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  ctx.setTransform(1, 0, 0, 1, 0, 0);

  // Automatic anti-fraud watermark using official Peru server time (immune to phone clock changes)
  const lima = getLimaParts(getSyncedNow());
  const datePart = lima.dateFormatted;
  const timePart = lima.timeString;
  const sedeLabel = resolvedLocation.value?.nombre || 'Campo';
  const gpsLabel = userCoordinates.value
    ? `GPS: ${userCoordinates.value.lat.toFixed(5)}, ${userCoordinates.value.lng.toFixed(5)}`
    : 'GPS: Sin señal';

  const barHeight = 52;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
  ctx.fillRect(0, canvas.height - barHeight, canvas.width, barHeight);

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 12px sans-serif';
  ctx.fillText(`CONSORCIO OPERACIONES ANDES PERU  |  ${sedeLabel}`, 10, canvas.height - 32);

  ctx.fillStyle = '#4ade80';
  ctx.font = 'bold 12px monospace';
  ctx.fillText(`${datePart} ${timePart}   •   ${gpsLabel}`, 10, canvas.height - 12);
  
  return canvas.toDataURL('image/jpeg', 0.72);
};

// GPS GEOLOCATION FUNCTIONS
const getGPSLocation = () => {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('La geolocalización no está soportada por este navegador.'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        resolve({
          lat: position.coords.latitude,
          lng: position.coords.longitude,
          accuracy: Math.round(position.coords.accuracy || 0)
        });
      },
      (error) => {
        let msg = 'Error al obtener ubicación GPS.';
        if (error.code === error.PERMISSION_DENIED) {
          msg = 'Acceso de ubicación denegado. Active el GPS y brinde permisos al navegador.';
        } else if (error.code === error.POSITION_UNAVAILABLE) {
          msg = 'La ubicación GPS no está disponible en este momento.';
        } else if (error.code === error.TIMEOUT) {
          msg = 'Tiempo de espera agotado al leer GPS. Intente nuevamente.';
        }
        reject(new Error(msg));
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
    );
  });
};

const verifyLocationRestriction = async () => {
  geolocationError.value = '';
  userCoordinates.value = null;
  distanceToOffice.value = null;
  officeGeocerca.value = null; // Trabajo en campo sin oficina fija: registra GPS auditable sin bloqueo por radio
  
  checkingLocation.value = true;
  try {
    const coords = await getGPSLocation();
    userCoordinates.value = coords;
    toast.success('Ubicación GPS capturada correctamente.');
  } catch (err) {
    console.error('GPS error:', err);
    geolocationError.value = err.message;
    toast.error(err.message);
  } finally {
    checkingLocation.value = false;
  }
};

const handleVerification = async () => {
  if (!selectedTechId.value) {
    toast.error('Por favor, selecciona tu nombre.');
    return;
  }
  if (!dniInput.value || dniInput.value.length < 8) {
    toast.error('Por favor, ingresa tu DNI completo (8 dígitos).');
    return;
  }

  // Find tech by ID directly
  const tech = activeTechnicians.value.find(t => t.id === selectedTechId.value);

  if (!tech) {
    toast.error('Técnico no encontrado.');
    return;
  }

  // Verify DNI
  if (tech.dni !== dniInput.value.trim()) {
    toast.error('DNI incorrecto. Inténtelo de nuevo.');
    return;
  }

  loading.value = true;
  try {
    verifiedTech.value = tech;
    // Fetch today's record
    const todayStr = getLocalDateString();
    const records = await attendanceService.getAttendanceByDate(todayStr);
    todayRecord.value = records[tech.id] || null;
    step.value = 2;
    toast.success(`Identidad verificada. ¡Hola ${tech.fullName.split(' ')[0]}!`);
    
    // Iniciar cámara y verificar geocerca
    startCamera();
    verifyLocationRestriction(tech);
  } catch (err) {
    console.error('Error fetching today record:', err);
    toast.error('Error al conectar con la base de datos.');
  } finally {
    loading.value = false;
  }
};

const formatTime = (timestamp) => {
  if (!timestamp) return '-';
  const date = timestamp.toDate ? timestamp.toDate() : new Date(timestamp);
  return date.toLocaleTimeString('es-PE', {
    timeZone: 'America/Lima',
    hour: '2-digit',
    minute: '2-digit'
  });
};

const handleMark = async (type) => {
  if (!verifiedTech.value) return;

  // Re-sync official server time before validating window
  await syncServerTime();
  updateClock();
  clockDriftWarning.value = Math.abs(getDeviceClockDriftMinutes()) >= 3;

  // Validar ventana horaria de entrada (07:30 am a 09:00 am - Hora oficial de Perú)
  if (type === 'checkIn') {
    const lima = getLimaParts(getSyncedNow());
    if (lima.hours < 7 || (lima.hours === 7 && lima.minutes < 30)) {
      toast.error(`El registro de entrada inicia a las 07:30 am (Hora oficial: ${lima.shortTime}).`);
      return;
    }
    if (lima.hours >= 9) {
      toast.error(`El registro de entrada cerró a las 09:00 am (Hora oficial: ${lima.shortTime}).`);
      return;
    }
  }

  // 1. Validar GPS obligatorio en campo (sin bloqueo de oficina fija)
  if (geolocationError.value) {
    toast.error(`GPS requerido: ${geolocationError.value}`);
    return;
  }
  if (checkingLocation.value) {
    toast.error('Determinando ubicación GPS actual. Espere un momento...');
    return;
  }
  if (!userCoordinates.value) {
    toast.error('Active el GPS para registrar su ubicación en campo.');
    return;
  }

  // 2. Validar captura de selfie
  let selfieBase64 = null;
  if (isCameraReady.value) {
    selfieBase64 = captureSelfie();
  } else {
    toast.error('La cámara no está lista. Por favor actívala para marcar asistencia.');
    return;
  }

  loading.value = true;
  try {
    const extraData = {};
    const locData = {
      lat: userCoordinates.value.lat,
      lng: userCoordinates.value.lng,
      accuracy: userCoordinates.value.accuracy || null
    };

    if (type === 'checkIn') {
      extraData.checkInPhoto = selfieBase64;
      if (locData) extraData.checkInLocation = locData;
    } else {
      extraData.checkOutPhoto = selfieBase64;
      if (locData) extraData.checkOutLocation = locData;
    }

    const { data } = await attendanceStore.registerSelfAttendance(
      verifiedTech.value.id,
      type,
      extraData,
      getLocalDateString()
    );
    
    successType.value = type === 'checkIn' ? 'Entrada' : 'Salida';
    const timestamp = type === 'checkIn' ? data.checkIn : data.checkOut;
    successTime.value = formatTime(timestamp);
    successMessage.value = `Has registrado tu ${successType.value.toLowerCase()} correctamente a las ${successTime.value}.`;
    
    stopCamera();
    step.value = 3;
    startCountdown();
  } catch (err) {
    toast.error(err.message || 'Error al registrar la marcación.');
  } finally {
    loading.value = false;
  }
};

const startCountdown = () => {
  countdown.value = 5;
  if (countdownTimer) clearInterval(countdownTimer);
  countdownTimer = setInterval(() => {
    countdown.value--;
    if (countdown.value <= 0) {
      clearInterval(countdownTimer);
      resetFlow();
    }
  }, 1000);
};

const resetFlow = () => {
  step.value = 1;
  selectedTechId.value = '';
  dniInput.value = '';
  verifiedTech.value = null;
  todayRecord.value = null;
  stopCamera();
  if (countdownTimer) clearInterval(countdownTimer);
};

const handleBack = () => {
  step.value = 1;
  dniInput.value = '';
  stopCamera();
};
</script>

<template>
  <div class="min-h-screen w-full flex items-center justify-center p-4 bg-gradient-to-br from-emerald-950 via-background to-teal-950">
    <!-- Main Card container -->
    <div class="w-full max-w-md p-6 rounded-2xl border border-primary/20 bg-card/85 backdrop-blur-md shadow-2xl relative overflow-hidden transition-all duration-300">
      
      <!-- Brand Logo / Header -->
      <div class="flex flex-col items-center mb-6 text-center">
        <div class="bg-white rounded-xl px-4 py-2.5 border border-primary/20 mb-3 shadow-sm">
          <img :src="logoFull" alt="Consorcio Operaciones Andes Perú" class="h-10 w-auto object-contain" />
        </div>
        <h2 class="text-lg font-bold tracking-tight text-foreground">Registro de Asistencia</h2>
        <p class="text-[11px] text-muted-foreground uppercase tracking-wider font-bold">CONSORCIO OPERACIONES ANDES PERU</p>
        <div
          v-if="isSedeLocked"
          class="mt-2 inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-primary/10 border border-primary/20 text-primary text-xs font-bold"
        >
          <Building2 :size="13" />
          <span>{{ resolvedLocation?.nombre || 'Sede asignada' }}</span>
        </div>
      </div>

      <!-- Loading State -->
      <div v-if="loading && step === 1" class="flex flex-col items-center justify-center py-10 gap-3">
        <RefreshCw class="h-8 w-8 animate-spin text-primary" />
        <p class="text-xs text-muted-foreground">Cargando...</p>
      </div>

      <!-- STEP 1: Identification -->
      <div v-else-if="step === 1" class="space-y-4">
        <!-- Database Error Banner -->
        <div v-if="dbError" class="p-3.5 rounded-xl bg-destructive/10 border border-destructive/20 text-destructive text-xs font-bold text-center leading-relaxed">
          {{ dbError }}<br>
          <span class="text-[10px] opacity-80">Por favor, recarga la página o contacta al administrador.</span>
        </div>

        <p class="text-xs text-center text-muted-foreground">
          {{ isSedeLocked
            ? 'Selecciona tu nombre y valida tu DNI para marcar tu ingreso o salida de hoy.'
            : 'Primero selecciona tu sede, luego elige tu nombre y valida tu DNI.' }}
        </p>

        <div class="space-y-3">
          <!-- Sede selector (only when not locked via URL /marcar/:sedeId) -->
          <div v-if="!isSedeLocked" class="grid gap-1.5">
            <Label for="sede-select" class="font-bold text-xs uppercase tracking-wider text-muted-foreground">Tu Sede</Label>
            <div class="relative">
              <Building2 class="absolute left-3 top-3 text-muted-foreground pointer-events-none z-10" :size="16" />
              <select
                id="sede-select"
                v-model="selectedSedeId"
                class="flex h-10 w-full rounded-md border border-input bg-background pl-9 pr-8 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 font-bold cursor-pointer appearance-none"
              >
                <option value="" disabled>Selecciona tu sede...</option>
                <option v-for="loc in availableLocations" :key="loc.id" :value="loc.id">
                  {{ loc.nombre }} ({{ loc.codigo }})
                </option>
              </select>
              <span class="absolute right-3 top-3 text-muted-foreground pointer-events-none text-[10px]">▼</span>
            </div>
            <p v-if="locationsBlocked && availableLocations.length === 0" class="text-[11px] text-amber-600 font-semibold">
              Solicita al administrador el enlace directo de tu sede para marcar asistencia.
            </p>
          </div>

          <!-- Dropdown selection -->
          <div class="grid gap-1.5">
            <Label for="tech-select" class="font-bold text-xs uppercase tracking-wider text-muted-foreground">Tu Nombre Completo</Label>
            <div class="relative">
              <User class="absolute left-3 top-3 text-muted-foreground pointer-events-none z-10" :size="16" />
              <select
                id="tech-select"
                v-model="selectedTechId"
                :disabled="!effectiveLocationId"
                class="flex h-10 w-full rounded-md border border-input bg-background pl-9 pr-8 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 font-bold cursor-pointer appearance-none disabled:opacity-60 disabled:cursor-not-allowed"
              >
                <option value="" disabled>
                  {{ !effectiveLocationId
                    ? 'Primero selecciona tu sede...'
                    : (activeTechnicians.length === 0 ? 'No hay personal activo en esta sede' : 'Selecciona tu nombre de la lista...') }}
                </option>
                <option v-for="t in activeTechnicians" :key="t.id" :value="t.id">
                  {{ t.fullName }}
                </option>
              </select>
              <span class="absolute right-3 top-3 text-muted-foreground pointer-events-none text-[10px]">▼</span>
            </div>
          </div>

          <!-- DNI Input -->
          <div class="grid gap-1.5">
            <Label for="dni-input" class="font-bold text-xs uppercase tracking-wider text-muted-foreground">Tu número de DNI</Label>
            <div class="relative">
              <Fingerprint class="absolute left-3 top-3 text-muted-foreground" :size="16" />
              <input
                id="dni-input"
                type="text"
                pattern="[0-9]*"
                maxlength="8"
                v-model="dniInput"
                placeholder="Ingresa los 8 dígitos"
                class="flex h-10 w-full rounded-md border border-input bg-background pl-9 pr-3 py-2 text-sm ring-offset-background file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 font-bold"
                @keyup.enter="handleVerification"
              />
            </div>
          </div>

          <Button @click="handleVerification" class="w-full h-11 font-bold mt-2 shadow-md gap-1.5 transition-all active:scale-[0.98]">
            Verificar Identidad <ChevronRight :size="16" />
          </Button>
        </div>
      </div>

      <!-- STEP 2: Attendance Actions -->
      <div v-else-if="step === 2" class="space-y-5">
        <!-- Back Button -->
        <button @click="handleBack" class="flex items-center gap-1.5 text-xs font-bold text-muted-foreground hover:text-foreground transition-colors">
          <ArrowLeft :size="14" /> Regresar
        </button>

        <!-- Tech Info Profile Box -->
        <div class="p-3.5 rounded-xl bg-primary/5 border border-primary/10 flex items-start gap-3">
          <div class="h-9 w-9 rounded-lg bg-primary/10 flex items-center justify-center shrink-0 border border-primary/20">
            <User class="text-primary h-5 w-5" />
          </div>
          <div>
            <h4 class="text-sm font-bold leading-tight">{{ verifiedTech?.fullName }}</h4>
            <p class="text-[10px] text-muted-foreground uppercase font-bold tracking-wider mt-0.5">{{ verifiedTech?.role }}</p>
          </div>
        </div>

        <!-- Clock Box -->
        <div class="text-center py-4 bg-muted/30 border border-border/50 rounded-xl relative overflow-hidden">
          <Clock class="absolute top-2 right-2 text-muted-foreground/10" :size="80" />
          <div class="text-3xl font-mono font-bold tracking-tight text-primary">{{ currentTime }}</div>
          <div class="text-[10px] uppercase font-bold tracking-wider text-muted-foreground mt-1 capitalize">{{ currentDate }}</div>
          <div class="text-[9px] font-bold text-emerald-600 dark:text-emerald-400 mt-1">
            Hora oficial de Perú (servidor)
          </div>
          <div v-if="clockDriftWarning" class="mt-1.5 mx-3 px-2 py-1 rounded bg-amber-500/15 border border-amber-500/30 text-[9px] font-bold text-amber-700 dark:text-amber-400">
            ⚠️ La hora de tu celular no coincide con la hora oficial. Se registrará la hora del servidor.
          </div>
        </div>


        <!-- Camera & GPS Verification Container -->
        <div class="flex flex-col items-center gap-2.5 border border-border/85 rounded-xl p-3.5 bg-card shadow-sm">
          <div class="w-full space-y-1">
            <div class="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-muted-foreground">
              <Camera :size="14" class="text-primary" />
              <span>Foto de Verificación en Campo</span>
            </div>
            <p class="text-[10px] text-muted-foreground leading-snug">
              Tómate la foto con chaleco/uniforme en tu zona de trabajo. Se estampará automáticamente la hora y ubicación GPS.
            </p>
          </div>

          <!-- Video Stream -->
          <div class="relative w-full aspect-video rounded-lg border-2 border-primary/20 bg-muted overflow-hidden flex items-center justify-center shadow-inner">
            <video 
              ref="videoRef" 
              autoplay 
              playsinline 
              muted
              class="w-full h-full object-cover transform -scale-x-100" 
              v-show="isCameraReady"
            ></video>
            <canvas ref="canvasRef" class="hidden"></canvas>

            <!-- Loading and Error Placeholders -->
            <div v-if="!isCameraReady && !cameraError" class="flex flex-col items-center gap-2 text-muted-foreground p-4 text-center">
              <div class="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
              <span class="text-[10px] font-semibold">Iniciando cámara frontal...</span>
            </div>
            <div v-if="cameraError" class="flex flex-col items-center gap-1.5 text-destructive p-4 text-center">
              <AlertCircle :size="20" class="opacity-85" />
              <span class="text-[10px] font-bold leading-tight">{{ cameraError }}</span>
            </div>
          </div>

          <!-- GPS Location Audit Box -->
          <div class="w-full mt-1.5 border-t pt-2">
            <div class="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-muted-foreground mb-1">
              <span class="flex items-center gap-1"><MapPin :size="11" class="text-primary" /> Ubicación GPS en Campo</span>
              
              <span v-if="checkingLocation" class="text-amber-500 flex items-center gap-1 animate-pulse">
                <RefreshCw :size="10" class="animate-spin" /> Obteniendo...
              </span>
              <span v-else-if="geolocationError" class="text-rose-500 font-bold">
                ⚠️ GPS requerido
              </span>
              <span v-else-if="userCoordinates" class="text-emerald-500 font-bold">
                ✅ GPS capturado
              </span>
            </div>

            <div class="text-[10px] font-semibold text-muted-foreground leading-snug">
              <div v-if="checkingLocation" class="text-amber-500/80">
                Obteniendo coordenadas GPS de tu ubicación actual...
              </div>
              <div v-else-if="geolocationError" class="flex items-center justify-between gap-2 text-rose-500 leading-tight">
                <span>{{ geolocationError }}</span>
                <button type="button" @click="verifyLocationRestriction" class="shrink-0 underline font-bold text-primary cursor-pointer">
                  Reintentar
                </button>
              </div>
              <div v-else-if="userCoordinates" class="flex items-center justify-between w-full gap-2">
                <span class="font-mono text-[10px]">
                  📍 {{ userCoordinates.lat.toFixed(5) }}, {{ userCoordinates.lng.toFixed(5) }}
                  <span v-if="userCoordinates.accuracy" class="opacity-70">(±{{ userCoordinates.accuracy }}m)</span>
                </span>
                <a
                  :href="`https://www.google.com/maps?q=${userCoordinates.lat},${userCoordinates.lng}`"
                  target="_blank"
                  rel="noopener"
                  class="text-primary underline shrink-0"
                >
                  Ver mapa
                </a>
              </div>
            </div>
          </div>
        </div>

        <!-- Mark Buttons Area -->
        <div class="grid gap-3.5">
          <!-- Entrada (Check In) -->
          <div class="border border-border/80 rounded-xl p-3.5 flex flex-col items-center justify-center text-center bg-card shadow-sm">
            <div class="flex items-center gap-2 mb-2">
              <LogIn :size="16" class="text-emerald-500" />
              <span class="text-xs font-bold uppercase tracking-wider text-muted-foreground">Registro de Entrada</span>
            </div>
            
            <template v-if="todayRecord?.checkIn">
              <div class="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 font-bold text-sm bg-emerald-500/10 px-3 py-1.5 rounded-lg border border-emerald-500/20">
                <CheckCircle2 :size="14" />
                <span>Marcada a las {{ formatTime(todayRecord.checkIn) }}</span>
              </div>
            </template>
            <template v-else-if="isBeforeCheckInStart">
              <div class="flex flex-col items-center gap-1.5 bg-amber-500/10 p-2.5 rounded-lg border border-amber-500/20 max-w-[280px]">
                <Clock :size="16" class="text-amber-500 shrink-0" />
                <span class="text-[10px] font-bold text-amber-600 dark:text-amber-400 leading-tight">
                  El registro de entrada estará disponible a partir de las 07:30 am.
                </span>
              </div>
            </template>
            <template v-else-if="isAfterCheckInEnd">
              <div class="flex flex-col items-center gap-1.5 bg-rose-500/10 p-2.5 rounded-lg border border-rose-500/20 max-w-[280px]">
                <AlertCircle :size="16" class="text-rose-500 shrink-0" />
                <span class="text-[10px] font-bold text-rose-600 dark:text-rose-400 leading-tight">
                  El registro de entrada cerró a las 09:00 am.
                </span>
              </div>
            </template>
            <template v-else>
              <Button 
                @click="handleMark('checkIn')" 
                :disabled="loading || checkingLocation || !!geolocationError || !userCoordinates || !isCameraReady" 
                class="w-full bg-emerald-600 hover:bg-emerald-500 font-bold text-xs uppercase tracking-wider shadow-md disabled:opacity-40"
              >
                Registrar Entrada
              </Button>
              <div v-if="geolocationError || !userCoordinates" class="mt-2 text-[9px] text-rose-500 font-bold leading-normal">
                ⚠️ Active la ubicación GPS y brinde permisos al navegador para marcar en campo.
              </div>
              <div v-else-if="!isCameraReady && !cameraError" class="mt-2 text-[9px] text-amber-500 font-bold leading-normal">
                ⚠️ Esperando activación de la cámara para la selfie obligatoria.
              </div>
            </template>
          </div>

          <!-- Salida (Check Out) -->
          <div class="border border-border/80 rounded-xl p-3.5 flex flex-col items-center justify-center text-center bg-card shadow-sm">
            <div class="flex items-center gap-2 mb-2">
              <LogOut :size="16" class="text-sky-500" />
              <span class="text-xs font-bold uppercase tracking-wider text-muted-foreground">Registro de Salida</span>
            </div>

            <template v-if="todayRecord?.checkOut">
              <div class="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 font-bold text-sm bg-emerald-500/10 px-3 py-1.5 rounded-lg border border-emerald-500/20">
                <CheckCircle2 :size="14" />
                <span>Marcada a las {{ formatTime(todayRecord.checkOut) }}</span>
              </div>
            </template>
            <template v-else-if="!todayRecord?.checkIn">
              <div class="flex flex-col items-center gap-1.5 bg-amber-500/10 p-2.5 rounded-lg border border-amber-500/20 max-w-[280px]">
                <AlertCircle :size="16" class="text-amber-500 shrink-0" />
                <span class="text-[10px] font-bold text-amber-600 dark:text-amber-400 leading-tight">
                  Debe registrar su entrada primero para poder marcar la salida.
                </span>
              </div>
            </template>
            <template v-else-if="isCheckoutDisabled">
              <div class="flex flex-col items-center gap-1.5 p-2.5 rounded-lg border max-w-[280px]"
                :class="getLimaParts(serverNow).hours < 8 ? 'bg-amber-500/10 border-amber-500/20 text-amber-600 dark:text-amber-400' : 'bg-rose-500/10 border-rose-500/20 text-rose-600 dark:text-rose-400'">
                <AlertCircle :size="16" class="shrink-0" />
                <span class="text-[10px] font-bold leading-tight">
                  {{ checkoutDisabledReason }}
                </span>
              </div>
            </template>
            <template v-else>
              <Button 
                @click="handleMark('checkOut')" 
                :disabled="loading || checkingLocation || !!geolocationError || !userCoordinates || !isCameraReady" 
                class="w-full bg-sky-600 hover:bg-sky-500 font-bold text-xs uppercase tracking-wider shadow-md disabled:opacity-40"
              >
                Registrar Salida
              </Button>
              <div v-if="geolocationError || !userCoordinates" class="mt-2 text-[9px] text-rose-500 font-bold leading-normal">
                ⚠️ Active la ubicación GPS y brinde permisos al navegador para marcar en campo.
              </div>
              <div v-else-if="!isCameraReady && !cameraError" class="mt-2 text-[9px] text-amber-500 font-bold leading-normal">
                ⚠️ Esperando activación de la cámara para la selfie obligatoria.
              </div>
            </template>
          </div>
        </div>

        <button @click="resetFlow" class="w-full text-center text-xs text-muted-foreground hover:text-foreground font-bold hover:underline transition-all">
          No soy yo, salir
        </button>
      </div>

      <!-- STEP 3: Success Screen -->
      <div v-else-if="step === 3" class="text-center py-6 space-y-5 animate-in fade-in zoom-in duration-300">
        <div class="flex justify-center">
          <div class="h-20 w-20 rounded-full bg-emerald-500/10 flex items-center justify-center border-2 border-emerald-500/30 shadow-lg shadow-emerald-500/15">
            <CheckCircle2 class="text-emerald-500 h-12 w-12" />
          </div>
        </div>

        <div class="space-y-1.5">
          <h3 class="text-xl font-bold text-foreground">¡Marcación Registrada!</h3>
          <p class="text-sm font-bold text-primary">{{ verifiedTech?.fullName }}</p>
          <p class="text-xs text-muted-foreground px-4 leading-relaxed mt-1">
            {{ successMessage }}
          </p>
        </div>

        <!-- Success countdown timer -->
        <div class="p-3 bg-muted/30 rounded-xl max-w-[280px] mx-auto text-xs font-bold text-muted-foreground border border-border/40">
          Reiniciando pantalla en <span class="text-primary font-mono text-sm px-1.5 py-0.5 rounded bg-primary/10 border border-primary/20">{{ countdown }}</span> segundos...
        </div>

        <Button @click="resetFlow" variant="outline" class="w-full font-bold">
          Registrar Otra Asistencia
        </Button>
      </div>

    </div>
  </div>
</template>

<style scoped>
/* Scoped adjustments for smooth view sizing */
.bg-background {
  background-color: var(--background);
}
.bg-card {
  background-color: var(--card);
}
</style>
