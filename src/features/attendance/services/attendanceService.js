import { 
  collection, 
  query, 
  where, 
  getDocs, 
  getDocFromServer,
  getDoc,
  addDoc, 
  updateDoc, 
  doc, 
  serverTimestamp,
  setDoc,
  deleteDoc,
  deleteField,
  onSnapshot
} from 'firebase/firestore';
import { firestore } from '@/firebase';
import { getLimaParts } from '@/lib/serverTime';

const COLLECTION_NAME = 'attendances';

export const attendanceService = {
  /**
   * Subscribes to real-time attendance changes for a specific date
   */
  subscribeAttendanceByDate(date, onUpdate, onError) {
    const q = query(
      collection(firestore, COLLECTION_NAME),
      where('date', '==', date)
    );
    return onSnapshot(q, (querySnapshot) => {
      const records = {};
      querySnapshot.forEach((doc) => {
        records[doc.data().technicianId] = {
          id: doc.id,
          ...doc.data()
        };
      });
      onUpdate(records);
    }, onError);
  },

  /**
   * Fetches attendance for a specific date
   * @param {string} date - ISO date string (YYYY-MM-DD)
   */
  async getAttendanceByDate(date) {
    const q = query(
      collection(firestore, COLLECTION_NAME),
      where('date', '==', date)
    );
    const querySnapshot = await getDocs(q);
    const records = {};
    querySnapshot.forEach((doc) => {
      records[doc.data().technicianId] = {
        id: doc.id,
        ...doc.data()
      };
    });
    return records;
  },

  /**
   * Fetches attendance for a range of dates
   */
  async getAttendanceByDateRange(startDate, endDate) {
    const q = query(
      collection(firestore, COLLECTION_NAME),
      where('date', '>=', startDate),
      where('date', '<=', endDate)
    );
    const querySnapshot = await getDocs(q);
    const recordsByDate = {};
    querySnapshot.forEach((doc) => {
      const data = doc.data();
      if (!recordsByDate[data.date]) recordsByDate[data.date] = {};
      recordsByDate[data.date][data.technicianId] = {
        id: doc.id,
        ...data
      };
    });
    return recordsByDate;
  },

  /**
   * Records or updates attendance for a technician
   */
  async saveAttendance(data) {
    const { id, ...rest } = data;
    const now = serverTimestamp();
    
    if (id) {
      // Update existing
      const docRef = doc(firestore, COLLECTION_NAME, id);
      await updateDoc(docRef, {
        ...rest,
        updatedAt: now
      });
      return id;
    } else {
      // Create new
      const docRef = await addDoc(collection(firestore, COLLECTION_NAME), {
        ...rest,
        createdAt: now,
        updatedAt: now
      });
      return docRef.id;
    }
  },

  /**
   * Registers self-attendance using authoritative Firestore serverTimestamp().
   * Completely immune to device clock, date, or timezone manipulation:
   * Google's server stamps the exact UTC time, then we read it back from server,
   * enforce official Peru (America/Lima) hours, and compute present/late status.
   */
  async registerSelfAttendanceWithServerTime(technicianId, type, extraData = {}, expectedDate = null) {
    // 1. Write using authoritative serverTimestamp()
    const targetDate = expectedDate || getLimaParts(new Date()).dateString;
    const recordsToday = await this.getAttendanceByDate(targetDate);
    const existingRecord = recordsToday[technicianId];

    if (type === 'checkIn' && existingRecord?.checkIn) {
      throw new Error('Ya registraste tu entrada hoy.');
    }
    if (type === 'checkOut') {
      if (!existingRecord?.checkIn) {
        throw new Error('Debe registrar su entrada primero para poder marcar la salida.');
      }
      if (existingRecord?.checkOut) {
        throw new Error('Ya registraste tu salida hoy.');
      }
    }

    const nowServer = serverTimestamp();
    let docRef;
    const createdNewDoc = !existingRecord?.id;

    if (existingRecord?.id) {
      docRef = doc(firestore, COLLECTION_NAME, existingRecord.id);
      await updateDoc(docRef, {
        ...extraData,
        [type]: nowServer,
        updatedAt: nowServer
      });
    } else {
      docRef = await addDoc(collection(firestore, COLLECTION_NAME), {
        technicianId,
        date: targetDate,
        status: 'present',
        ...extraData,
        [type]: nowServer,
        createdAt: nowServer,
        updatedAt: nowServer
      });
    }

    // 2. Read back the authoritative server-stamped timestamp from Google Firestore
    let snap;
    try {
      snap = await getDocFromServer(docRef);
    } catch {
      snap = await getDoc(docRef);
    }

    const savedData = snap.data() || {};
    const stampedField = savedData[type];
    const serverDate = stampedField?.toDate ? stampedField.toDate() : new Date();
    const lima = getLimaParts(serverDate);

    // Detect if the user's phone clock differed significantly (>= 3 minutes)
    const driftMin = Math.round((Date.now() - serverDate.getTime()) / 60000);
    const clockTampered = Math.abs(driftMin) >= 3;

    // 3. Enforce official Peru time windows on the authoritative server timestamp
    const rollback = async () => {
      if (createdNewDoc) {
        await deleteDoc(docRef);
      } else {
        const revertPayload = { [type]: deleteField(), updatedAt: serverTimestamp() };
        if (type === 'checkIn') {
          revertPayload.checkInPhoto = deleteField();
          revertPayload.checkInLocation = deleteField();
        } else {
          revertPayload.checkOutPhoto = deleteField();
          revertPayload.checkOutLocation = deleteField();
        }
        await updateDoc(docRef, revertPayload);
      }
    };

    if (type === 'checkIn') {
      const tooEarly = lima.hours < 7 || (lima.hours === 7 && lima.minutes < 30);
      const tooLate = lima.hours >= 9;
      if (tooEarly) {
        await rollback();
        throw new Error(`El registro de entrada inicia a las 07:30 am (Hora oficial de Perú: ${lima.shortTime}).`);
      }
      if (tooLate) {
        await rollback();
        throw new Error(`El registro de entrada cerró a las 09:00 am (Hora oficial de Perú: ${lima.shortTime}).`);
      }

      // Check duplicate if phone date was forged to a different day than real Peru date
      if (lima.dateString !== targetDate) {
        const realTodayRecords = await this.getAttendanceByDate(lima.dateString);
        const existingReal = realTodayRecords[technicianId];
        if (existingReal && existingReal.id !== docRef.id && existingReal.checkIn) {
          await rollback();
          throw new Error('Ya registraste tu entrada hoy según la fecha oficial de Perú.');
        }
      }

      const computedStatus = (lima.hours > 8 || (lima.hours === 8 && lima.minutes > 0))
        ? 'late'
        : 'present';

      const finalPatch = {
        date: lima.dateString,
        status: computedStatus,
        timeSource: 'firestore_server',
        ...(clockTampered ? { clockTampered: true, deviceClockDriftMin: driftMin } : {}),
        updatedAt: serverTimestamp()
      };
      await updateDoc(docRef, finalPatch);

      return {
        id: docRef.id,
        date: lima.dateString,
        data: {
          ...savedData,
          ...finalPatch,
          checkIn: serverDate,
          id: docRef.id
        }
      };
    } else {
      const isSat = lima.dayOfWeek === 6;
      const checkoutClosed = isSat
        ? (lima.hours < 8 || lima.hours >= 16)
        : (lima.hours < 8 || lima.hours > 18 || (lima.hours === 18 && lima.minutes >= 30));

      if (checkoutClosed) {
        await rollback();
        const limitStr = isSat ? '16:00' : '18:30';
        const reason = lima.hours < 8
          ? 'La salida está disponible desde las 08:00 am'
          : `La marcación de salida cerró a las ${limitStr}`;
        throw new Error(`${reason} (Hora oficial de Perú: ${lima.shortTime}).`);
      }

      const finalPatch = {
        timeSource: 'firestore_server',
        ...(clockTampered ? { clockTampered: true, deviceClockDriftMin: driftMin } : {}),
        updatedAt: serverTimestamp()
      };
      await updateDoc(docRef, finalPatch);

      return {
        id: docRef.id,
        date: savedData.date || lima.dateString,
        data: {
          ...savedData,
          ...finalPatch,
          checkOut: serverDate,
          id: docRef.id
        }
      };
    }
  },

  /**
   * Deletes an attendance record
   */
  async deleteAttendance(id) {
    const docRef = doc(firestore, COLLECTION_NAME, id);
    await deleteDoc(docRef);
  },

  /**
   * Batch mark multiple technicians as present
   */
  async markBulkAttendance(date, technicianIds) {
    const now = serverTimestamp();
    
    // Auto calculate 8am and 18pm (13pm on Saturdays)
    const [year, month, day] = date.split('-').map(Number);
    const d = new Date(year, month - 1, day);
    const dayOfWeek = d.getDay();
    
    const checkIn = new Date(d);
    checkIn.setHours(8, 0, 0, 0);
    
    const checkOut = new Date(d);
    if (dayOfWeek === 6) {
      checkOut.setHours(13, 0, 0, 0);
    } else {
      checkOut.setHours(18, 0, 0, 0);
    }

    const promises = technicianIds.map(techId => {
      return addDoc(collection(firestore, COLLECTION_NAME), {
        technicianId: techId,
        date,
        status: 'present',
        checkIn: checkIn,
        checkOut: checkOut,
        createdAt: now,
        updatedAt: now
      });
    });
    await Promise.all(promises);
  }
};
