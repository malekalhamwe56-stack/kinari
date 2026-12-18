/** Generic, localized push text. NEVER includes message content, names or photos (lock-screen privacy). */
export type PushType = 'message' | 'match' | 'like' | 'verification' | 'video_approved' | 'video_rejected' | 'call';
type L = 'en' | 'ar' | 'nl' | 'fr' | 'es' | 'de' | 'it' | 'pt' | 'tr';

const T: Record<PushType, Record<L, { title: string; body: string }>> = {
  message: {
    en: { title: 'Kinari', body: 'You have a new message' }, ar: { title: 'كيناري', body: 'لديك رسالة جديدة' },
    nl: { title: 'Kinari', body: 'Je hebt een nieuw bericht' }, fr: { title: 'Kinari', body: 'Vous avez un nouveau message' },
    es: { title: 'Kinari', body: 'Tienes un mensaje nuevo' }, de: { title: 'Kinari', body: 'Du hast eine neue Nachricht' },
    it: { title: 'Kinari', body: 'Hai un nuovo messaggio' }, pt: { title: 'Kinari', body: 'Você tem uma nova mensagem' },
    tr: { title: 'Kinari', body: 'Yeni bir mesajınız var' },
  },
  match: {
    en: { title: 'Kinari', body: 'You have a new match' }, ar: { title: 'كيناري', body: 'لديك تطابق جديد' },
    nl: { title: 'Kinari', body: 'Je hebt een nieuwe match' }, fr: { title: 'Kinari', body: 'Vous avez un nouveau match' },
    es: { title: 'Kinari', body: 'Tienes una nueva coincidencia' }, de: { title: 'Kinari', body: 'Du hast ein neues Match' },
    it: { title: 'Kinari', body: 'Hai un nuovo match' }, pt: { title: 'Kinari', body: 'Você tem um novo match' },
    tr: { title: 'Kinari', body: 'Yeni bir eşleşmeniz var' },
  },
  like: {
    en: { title: 'Kinari', body: 'Someone likes you' }, ar: { title: 'كيناري', body: 'هناك من أُعجب بك' },
    nl: { title: 'Kinari', body: 'Iemand vindt je leuk' }, fr: { title: 'Kinari', body: 'Quelqu’un vous apprécie' },
    es: { title: 'Kinari', body: 'Le gustas a alguien' }, de: { title: 'Kinari', body: 'Jemand mag dich' },
    it: { title: 'Kinari', body: 'Qualcuno ti apprezza' }, pt: { title: 'Kinari', body: 'Alguém gostou de você' },
    tr: { title: 'Kinari', body: 'Biri sizi beğendi' },
  },
  verification: {
    en: { title: 'Kinari', body: 'Your verification has an update' }, ar: { title: 'كيناري', body: 'هناك تحديث بشأن التحقق من هويتك' },
    nl: { title: 'Kinari', body: 'Er is een update over je verificatie' }, fr: { title: 'Kinari', body: 'Mise à jour de votre vérification' },
    es: { title: 'Kinari', body: 'Hay novedades sobre tu verificación' }, de: { title: 'Kinari', body: 'Neuigkeiten zu deiner Verifizierung' },
    it: { title: 'Kinari', body: 'Aggiornamento sulla tua verifica' }, pt: { title: 'Kinari', body: 'Há novidades sobre sua verificação' },
    tr: { title: 'Kinari', body: 'Doğrulamanızla ilgili bir güncelleme var' },
  },
  video_approved: {
    en: { title: 'Kinari', body: 'Your video introduction is live' }, ar: { title: 'كيناري', body: 'تم نشر فيديو التعريف الخاص بك' },
    nl: { title: 'Kinari', body: 'Je video-introductie staat live' }, fr: { title: 'Kinari', body: 'Votre vidéo de présentation est en ligne' },
    es: { title: 'Kinari', body: 'Tu vídeo de presentación ya está publicado' }, de: { title: 'Kinari', body: 'Dein Vorstellungsvideo ist online' },
    it: { title: 'Kinari', body: 'Il tuo video di presentazione è online' }, pt: { title: 'Kinari', body: 'Seu vídeo de apresentação foi publicado' },
    tr: { title: 'Kinari', body: 'Tanıtım videonuz yayında' },
  },
  video_rejected: {
    en: { title: 'Kinari', body: 'Your video introduction was not approved' }, ar: { title: 'كيناري', body: 'لم تتم الموافقة على فيديو التعريف' },
    nl: { title: 'Kinari', body: 'Je video-introductie is niet goedgekeurd' }, fr: { title: 'Kinari', body: 'Votre vidéo n’a pas été approuvée' },
    es: { title: 'Kinari', body: 'Tu vídeo de presentación no fue aprobado' }, de: { title: 'Kinari', body: 'Dein Vorstellungsvideo wurde nicht freigegeben' },
    it: { title: 'Kinari', body: 'Il tuo video non è stato approvato' }, pt: { title: 'Kinari', body: 'Seu vídeo de apresentação não foi aprovado' },
    tr: { title: 'Kinari', body: 'Tanıtım videonuz onaylanmadı' },
  },
  call: {
    en: { title: 'Kinari', body: 'Incoming call' }, ar: { title: 'كيناري', body: 'مكالمة واردة' }, nl: { title: 'Kinari', body: 'Inkomend gesprek' },
    fr: { title: 'Kinari', body: 'Appel entrant' }, es: { title: 'Kinari', body: 'Llamada entrante' }, de: { title: 'Kinari', body: 'Eingehender Anruf' },
    it: { title: 'Kinari', body: 'Chiamata in arrivo' }, pt: { title: 'Kinari', body: 'Chamada recebida' }, tr: { title: 'Kinari', body: 'Gelen arama' },
  },
};

export function pushText(type: string, locale: string): { title: string; body: string } | null {
  const t = T[type as PushType]; if (!t) return null;
  return t[(locale in t ? locale : 'en') as L];
}
