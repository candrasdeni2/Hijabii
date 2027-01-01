import { supabase } from './supabase.js';
import { BASE } from './routes.js';

const KEY = 'hijabii:fcm';

export async function initPush() {
  const Push = window.Capacitor?.Plugins?.PushNotifications;
  if (!Push) return; // di browser tidak jalan
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return;

  await Push.addListener('registration', async ({ value }) => {
    localStorage.setItem(KEY, value);
    const { error } = await supabase.rpc('save_fcm_token', { p_token: value });
    if (error) console.error(error);
  });
  await Push.addListener('registrationError', (e) => console.error(e));
  await Push.addListener('pushNotificationActionPerformed', ({ notification }) => {
    const path = notification.data?.path ?? '';
    if (/^(toko|admin|superadmin)\//.test(path))
      location.href = `${BASE}/${path.replace('/', '/index.html')}`;
  });

  const { receive } = await Push.requestPermissions();
  if (receive === 'granted') await Push.register();
}

export async function removePushToken() {
  const token = localStorage.getItem(KEY);
  if (token) await supabase.from('fcm_tokens').delete().eq('token', token);
}