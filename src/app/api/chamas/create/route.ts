import { NextResponse } from 'next/server';
import { after } from 'next/server';
import { isDeliverable, layout, sendEmail } from '@/lib/email';
import { SITE } from '@/lib/site';
import { requireUser, formatKenyanPhone } from '@/lib/require-user';
import { validateSchedule } from '@/lib/contribution-schedule';


export async function POST(request: Request) {
  try {
    // Creator is always the signed-in user; any user_id in the body is ignored.
    // The session client is enough under RLS: creators may insert the chama,
    // their own first membership and the wallet.
    const auth = await requireUser();
    if (auth.response) return auth.response;
    const { user, supabase } = auth;

    const body = await request.json();
    const {
      full_name,
      phone,
      chama_name,
      contribution_amount,
      contribution_frequency,
      contribution_dates,
      payment_type,
      till_number,
      paybill_number,
      account_number,
      phone_number,
      account_name
    } = body;

    // An unknown frequency (very old clients) still means monthly with no dates
    const schedule = validateSchedule(contribution_frequency ?? 'monthly', contribution_dates);
    if ('error' in schedule && contribution_frequency) {
      return NextResponse.json({ error: schedule.error }, { status: 400 });
    }
    const frequency = 'error' in schedule ? 'monthly' : schedule.frequency;
    const dates = 'error' in schedule ? [] : schedule.dates;

    if (!chama_name || !String(chama_name).trim()) {
      return NextResponse.json({ error: 'Please enter a group name.' }, { status: 400 });
    }

    // The auth trigger creates the profile at sign-up; this only fills in gaps.
    // Never write a placeholder phone: phone_number is unique, so a shared
    // default makes every sign-up after the first fail.
    const { data: profile } = await supabase
      .from('profiles')
      .select('id, full_name, phone_number')
      .eq('id', user.id)
      .maybeSingle();

    // Always send full_name: an upsert is checked as an INSERT first, so leaving the
    // NOT NULL column out failed with "null value in column full_name" whenever the
    // profile already existed.
    const typedName = typeof full_name === 'string' ? full_name.trim() : '';
    const profilePatch: Record<string, unknown> = {
      id: user.id,
      email: user.email ?? null,
      full_name: profile?.full_name || typedName || user.user_metadata?.full_name || user.user_metadata?.name || user.email?.split('@')[0] || 'Member',
    };
    // Phone numbers are added only through SMS verification (/api/phone/*)

    const { error: profileError } = await supabase
      .from('profiles')
      .upsert(profilePatch, { onConflict: 'id' });

    if (profileError) {
      console.error('Profile Error:', profileError);
      const msg = profileError.code === '23505'
        ? 'That phone number is already linked to another account.'
        : `Error saving profile: ${profileError.message}`;
      return NextResponse.json({ error: msg }, { status: profileError.code === '23505' ? 409 : 500 });
    }

    // 2. Create the Chama (trigger fills group_code)
    const { data: chamaData, error: chamaError } = await supabase
      .from('chamas_v2')
      .insert({
        name: String(chama_name).trim(),
        contribution_amount: Number(contribution_amount) || 0,
        contribution_frequency: frequency,
        created_by: user.id,
        status: 'active'
      })
      .select('id, name, group_code')
      .single();

    if (chamaError || !chamaData) {
      console.error('Chama Error:', chamaError);
      return NextResponse.json({ error: chamaError?.message || 'Could not create group' }, { status: 500 });
    }

    // Membership must exist before anything else that checks "is admin of chama"
    const { error: membershipError } = await supabase.from('chama_memberships').insert({
      profile_id: user.id,
      chama_id: chamaData.id,
      role: 'chairlady',
      trust_score: 100,
      status: 'active'
    });

    if (membershipError) {
      console.error('Membership Error:', membershipError);
      return NextResponse.json({ error: `Error creating membership: ${membershipError.message}` }, { status: 500 });
    }

    if (dates && dates.length > 0) {
      const { error: datesError } = await supabase
        .from('chama_contribution_dates')
        .insert(dates.map((due_date) => ({ chama_id: chamaData.id, due_date })));
      if (datesError) console.error('Contribution dates error:', datesError);
    }

    const [walletRes, activityRes] = await Promise.all([
      supabase.from('wallets').insert({ chama_id: chamaData.id, balance: 0 }),
      supabase.from('group_activity').insert({
        chama_id: chamaData.id,
        event_type: 'group_created',
        description: 'Group created'
      })
    ]);
    if (walletRes.error) console.error('Wallet Error:', walletRes.error);
    if (activityRes.error) console.error('Activity Error:', activityRes.error);

    // Payment config is optional; a failure here shouldn't undo the group
    if (payment_type && (till_number || paybill_number || phone_number)) {
      const { error: configError } = await supabase.from('chama_payment_config').insert({
        chama_id: chamaData.id,
        payment_type,
        till_number: till_number || null,
        paybill_number: paybill_number || null,
        account_number: account_number || null,
        phone_number: phone_number || null,
        account_name: account_name || null,
        is_verified: false
      });
      if (configError) console.error('Payment config Error:', configError);
    }

    // Email the new official their group code (skipped for phone-only accounts)
    if (isDeliverable(user.email) && chamaData.group_code) {
      const { html, text } = layout({
        heading: `${chamaData.name} is ready`,
        lines: ['Share this group code with your members. They type it when they sign up, and you approve each person.'],
        code: chamaData.group_code,
        button: { label: 'Open your group', url: `${SITE.url}/admin/dashboard` },
      });
      after(() => sendEmail(user.email!, `Your group code for ${chamaData.name}`, html, text).then(() => undefined));
    }

    return NextResponse.json({
      success: true,
      chama_id: chamaData.id,
      group_code: chamaData.group_code
    });
  } catch (error: any) {
    console.error('Create Chama Error:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
