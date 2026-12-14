import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

function loadLocalEnvIfPresent() {
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) return;

  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function generatePairingCode(length = 10): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(length);
  let raw = '';
  for (let i = 0; i < length; i += 1) {
    raw += alphabet[bytes[i] % alphabet.length];
  }
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}

async function main() {
  loadLocalEnvIfPresent();

  const supabaseUrl = getRequiredEnv('NEXT_PUBLIC_SUPABASE_URL');
  const serviceRoleKey = getRequiredEnv('SUPABASE_SERVICE_ROLE_KEY');
  const recipientName = process.env.RECIPIENT_NAME?.trim() || 'Aarav';
  const recipientPhone = getRequiredEnv('RECIPIENT_PHONE');
  const recipientEmail = getRequiredEnv('RECIPIENT_EMAIL').toLowerCase();
  const initialPassword = process.env.RECIPIENT_INITIAL_PASSWORD?.trim();

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // 1. Ensure recipient auth user exists (invite-only / no public signup)
  const { data: listedUsers, error: listError } = await admin.auth.admin.listUsers({
    page: 1,
    perPage: 100,
  });
  if (listError) {
    throw new Error(`Failed to list auth users: ${listError.message}`);
  }

  let recipientUser = listedUsers.users.find(
    (u) => u.email?.toLowerCase() === recipientEmail
  );

  if (!recipientUser) {
    if (!initialPassword || initialPassword.length < 8) {
      throw new Error(
        'Recipient auth user does not exist yet. Set RECIPIENT_INITIAL_PASSWORD (min 8 chars) to create it.'
      );
    }
    const { data: created, error: createError } = await admin.auth.admin.createUser({
      email: recipientEmail,
      password: initialPassword,
      email_confirm: true,
      user_metadata: { display_name: recipientName },
    });
    if (createError || !created.user) {
      throw new Error(`Failed to create recipient user: ${createError?.message}`);
    }
    recipientUser = created.user;
    console.log(`Created recipient auth user: ${recipientEmail}`);
  } else {
    console.log(`Found existing recipient auth user: ${recipientEmail}`);
  }

  // 2. Upsert profiles row with role = 'recipient'
  const { error: profileError } = await admin.from('profiles').upsert(
    {
      id: recipientUser.id,
      role: 'recipient',
      display_name: recipientName,
    },
    { onConflict: 'id' }
  );
  if (profileError) {
    throw new Error(`Failed to upsert profile: ${profileError.message}`);
  }

  // 3. Upsert sole active production trusted_recipient
  const { data: existingProd } = await admin
    .from('trusted_recipients')
    .select('id')
    .eq('is_test_recipient', false)
    .eq('is_active', true)
    .maybeSingle();

  if (existingProd) {
    const { error } = await admin
      .from('trusted_recipients')
      .update({
        user_id: recipientUser.id,
        name: recipientName,
        phone_e164: recipientPhone,
        email: recipientEmail,
      })
      .eq('id', existingProd.id);
    if (error) throw new Error(`Failed to update trusted_recipient: ${error.message}`);
    console.log(`Updated production trusted_recipient (${recipientPhone}, ${recipientEmail})`);
  } else {
    const { error } = await admin.from('trusted_recipients').insert({
      user_id: recipientUser.id,
      name: recipientName,
      phone_e164: recipientPhone,
      email: recipientEmail,
      is_test_recipient: false,
      is_active: true,
    });
    if (error) throw new Error(`Failed to insert trusted_recipient: ${error.message}`);
    console.log(`Seeded production trusted_recipient (${recipientPhone}, ${recipientEmail})`);
  }

  // 4. Optional isolated test recipient
  const testPhone = process.env.TEST_RECIPIENT_PHONE?.trim();
  const testEmail = process.env.TEST_RECIPIENT_EMAIL?.trim().toLowerCase();
  const testName = process.env.TEST_RECIPIENT_NAME?.trim() || 'SafeLink Test Recipient';
  if (testPhone && testEmail) {
    const { data: existingTest } = await admin
      .from('trusted_recipients')
      .select('id')
      .eq('is_test_recipient', true)
      .eq('is_active', true)
      .maybeSingle();

    if (existingTest) {
      await admin
        .from('trusted_recipients')
        .update({ name: testName, phone_e164: testPhone, email: testEmail })
        .eq('id', existingTest.id);
    } else {
      await admin.from('trusted_recipients').insert({
        name: testName,
        phone_e164: testPhone,
        email: testEmail,
        is_test_recipient: true,
        is_active: true,
      });
    }
    console.log(`Seeded isolated test_recipient (${testPhone}, ${testEmail})`);
  }

  // 5. Optional one-time pairing code generation via --pair-code
  if (process.argv.includes('--pair-code')) {
    const code = generatePairingCode(10);
    const normalized = code.replace(/[^A-Z0-9]/g, '');
    const tokenHash = crypto.createHash('sha256').update(normalized).digest('hex');
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    const { error } = await admin.from('device_pairing_tokens').insert({
      token_hash: tokenHash,
      device_label: "Saesha's iPhone",
      created_by: recipientUser.id,
      expires_at: expiresAt,
    });
    if (error) throw new Error(`Failed to generate pairing token: ${error.message}`);

    const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim() || 'http://localhost:3000';
    console.log(`\nOne-time pairing code (valid 10m): ${code}`);
    console.log(`Pairing URL: ${appUrl}/pair?code=${encodeURIComponent(code)}\n`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
