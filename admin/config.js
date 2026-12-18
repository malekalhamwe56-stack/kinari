// Copy to config.js. Public values only: the Supabase ANON key is public by design (RLS protects data). NEVER put a service-role key here.
window.KINARI_ADMIN_CONFIG = {
  apiUrl: "http://localhost:8080",
  supabaseUrl: "http://localhost:54321",
  supabaseAnonKey: "REPLACE_WITH_ANON_KEY",
};
