<script>
	import { enhance } from '$app/forms';
	let { data, form } = $props();

	const T = {
		da: {
			title: 'Tilmelding', first: 'Fornavn', last: 'Efternavn', email: 'E-mail', phone: 'Telefonnummer',
			submit: 'Tilmeld', sending: 'Sender…', done: 'Tak, {name}! Du er tilmeldt.', doneSub: 'Vi glæder os til at se dig.',
			closed: 'Tilmeldingen er lukket.', full: 'Eventet er fuldt booket.', missing: 'Udfyld venligst alle felter.', badEmail: 'Tjek venligst e-mailadressen.',
			badPhone: 'Tjek venligst telefonnummeret.', duplicate: 'Denne e-mail er allerede tilmeldt.', failed: 'Noget gik galt — prøv igen.',
			privacy: 'Vi bruger kun dine oplysninger i forbindelse med dette event.',
		},
		sv: {
			title: 'Anmälan', first: 'Förnamn', last: 'Efternamn', email: 'E-post', phone: 'Telefonnummer',
			submit: 'Anmäl mig', sending: 'Skickar…', done: 'Tack, {name}! Du är anmäld.', doneSub: 'Vi ser fram emot att träffa dig.',
			closed: 'Anmälan är stängd.', full: 'Evenemanget är fullbokat.', missing: 'Fyll i alla fält.', badEmail: 'Kontrollera e-postadressen.',
			badPhone: 'Kontrollera telefonnumret.', duplicate: 'Den här e-postadressen är redan anmäld.', failed: 'Något gick fel — försök igen.',
			privacy: 'Vi använder bara dina uppgifter i samband med detta event.',
		},
		no: {
			title: 'Påmelding', first: 'Fornavn', last: 'Etternavn', email: 'E-post', phone: 'Telefonnummer',
			submit: 'Meld meg på', sending: 'Sender…', done: 'Takk, {name}! Du er påmeldt.', doneSub: 'Vi gleder oss til å se deg.',
			closed: 'Påmeldingen er stengt.', full: 'Arrangementet er fullbooket.', missing: 'Fyll ut alle feltene.', badEmail: 'Sjekk e-postadressen.',
			badPhone: 'Sjekk telefonnummeret.', duplicate: 'Denne e-postadressen er allerede påmeldt.', failed: 'Noe gikk galt — prøv igjen.',
			privacy: 'Vi bruker kun opplysningene dine i forbindelse med dette eventet.',
		},
		en: {
			title: 'Sign up', first: 'First name', last: 'Last name', email: 'Email', phone: 'Phone number',
			submit: 'Sign up', sending: 'Sending…', done: 'Thanks, {name}! You’re signed up.', doneSub: 'We look forward to seeing you.',
			closed: 'Sign-up is closed.', full: 'This event is fully booked.', missing: 'Please fill in all fields.', badEmail: 'Please check the email address.',
			badPhone: 'Please check the phone number.', duplicate: 'This email is already signed up.', failed: 'Something went wrong — please try again.',
			privacy: 'We only use your details in connection with this event.',
		},
	};
	const t = $derived(T[data.lang] ?? T.en);
	const LOCALE = { da: 'da-DK', sv: 'sv-SE', no: 'nb-NO', en: 'en-GB' };
	const ERR = { missing: 'missing', email: 'badEmail', phone: 'badPhone', duplicate: 'duplicate', closed: 'closed', full: 'full' };

	function fmtDate(d) {
		if (!d) return '';
		try { return new Date(`${d}T12:00:00`).toLocaleDateString(LOCALE[data.lang] ?? 'en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }); }
		catch { return d; }
	}
	const when = $derived.by(() => {
		const e = data.event;
		const days = e.end_date && e.end_date !== e.date ? `${fmtDate(e.date)} – ${fmtDate(e.end_date)}` : fmtDate(e.date);
		const time = [e.start_time, e.end_time].filter(Boolean).join('–');
		return [days, time].filter(Boolean).join(', ');
	});

	let busy = $state(false);
	const v = $derived(/** @type {Record<string, string>} */ (form?.values ?? {}));
</script>

<svelte:head>
	<title>{t.title}{data.event.title ? ` — ${data.event.title}` : ''}</title>
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<meta name="robots" content="noindex" />
</svelte:head>

<main>
	<div class="card">
		<p class="kicker">{t.title}</p>
		{#if data.event.title}<h1>{data.event.title}</h1>{/if}
		{#if when}<p class="meta">{when}</p>{/if}
		{#if data.event.venue}<p class="meta">{data.event.venue}</p>{/if}

		{#if form?.done}
			<div class="done">
				<div class="check" aria-hidden="true">✓</div>
				<p class="done-title">{t.done.replace('{name}', form.first_name)}</p>
				<p class="done-sub">{t.doneSub}</p>
			</div>
		{:else if data.full || form?.error === 'full'}
			<p class="closed">{t.full}</p>
		{:else if !data.open || form?.error === 'closed'}
			<p class="closed">{t.closed}</p>
		{:else}
			<form method="POST" use:enhance={() => { busy = true; return async ({ update }) => { await update({ reset: false }); busy = false; }; }}>
				<div class="row">
					<label>{t.first}<input name="first_name" value={v.first_name ?? ''} autocomplete="given-name" maxlength="60" required /></label>
					<label>{t.last}<input name="last_name" value={v.last_name ?? ''} autocomplete="family-name" maxlength="60" required /></label>
				</div>
				<label>{t.email}<input name="email" type="email" value={v.email ?? ''} autocomplete="email" inputmode="email" maxlength="120" required /></label>
				<label>{t.phone}<input name="phone" type="tel" value={v.phone ?? ''} autocomplete="tel" inputmode="tel" maxlength="30" required /></label>
				<input class="hp" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" />
				{#if form?.error}<p class="err">{t[ERR[form.error]] ?? t.failed}</p>{/if}
				<button disabled={busy}>{busy ? t.sending : t.submit}</button>
				<p class="fine">{t.privacy}</p>
			</form>
		{/if}
	</div>
</main>

<style>
	:global(body) { margin: 0; background: #F4F1EA; }
	main { min-height: 100vh; display: flex; align-items: flex-start; justify-content: center; padding: 40px 16px; box-sizing: border-box; font-family: Nunito, system-ui, -apple-system, sans-serif; color: #00411E; }
	.card { width: 100%; max-width: 460px; background: #fff; border-radius: 18px; padding: 28px 24px; box-shadow: 0 8px 30px rgba(0, 65, 30, .08); }
	.kicker { margin: 0 0 6px; font-size: 12px; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; color: #F57832; }
	h1 { margin: 0 0 6px; font-size: 24px; font-weight: 900; line-height: 1.2; }
	.meta { margin: 0 0 2px; font-size: 14px; font-weight: 600; color: #4f6b58; }
	.meta::first-letter { text-transform: uppercase; }
	form { margin-top: 20px; }
	.row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
	@media (max-width: 380px) { .row { grid-template-columns: 1fr; } }
	label { display: flex; flex-direction: column; gap: 5px; font-size: 13px; font-weight: 800; color: #2d5a3d; margin-bottom: 12px; }
	input { font: inherit; font-size: 16px; font-weight: 600; padding: 11px 12px; border: 2px solid #E1EAD6; border-radius: 10px; outline: none; color: #00411E; background: #fff; width: 100%; box-sizing: border-box; }
	input:focus { border-color: #F57832; }
	.hp { position: absolute; left: -9999px; width: 1px; height: 1px; opacity: 0; }
	button { width: 100%; margin-top: 4px; font: inherit; font-size: 17px; font-weight: 900; color: #fff; background: #F57832; border: 0; border-radius: 12px; padding: 14px; cursor: pointer; }
	button:hover { background: #e2671f; }
	button:disabled { opacity: .7; cursor: default; }
	.err { margin: 0 0 10px; color: #d62f4b; font-weight: 700; font-size: 14px; }
	.fine { margin: 12px 0 0; font-size: 12px; color: #6b7f71; text-align: center; }
	.closed { margin: 20px 0 0; padding: 14px; background: #F4F4F5; border-radius: 10px; font-weight: 700; text-align: center; color: #52525B; }
	.done { margin-top: 22px; text-align: center; }
	.check { width: 52px; height: 52px; margin: 0 auto 10px; border-radius: 50%; background: #DCFCE7; color: #15803D; font-size: 28px; font-weight: 900; display: flex; align-items: center; justify-content: center; }
	.done-title { margin: 0 0 4px; font-size: 19px; font-weight: 900; }
	.done-sub { margin: 0; color: #4f6b58; font-weight: 600; }
</style>
