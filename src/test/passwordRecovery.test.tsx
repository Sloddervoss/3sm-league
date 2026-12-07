import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ setSession: vi.fn(), updateUser: vi.fn(), signOut: vi.fn(), reset: vi.fn(), create: vi.fn() }));
vi.mock('@supabase/supabase-js', () => ({ createClient: mocks.create }));
vi.mock('@/components/Navbar', () => ({ default: () => null }));
vi.mock('@/components/Footer', () => ({ default: () => null }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllEnvs(); vi.resetModules(); window.history.replaceState(null, '', '/'); });

async function open(path: string) {
  vi.stubEnv('VITE_SUPABASE_URL', 'https://auth.example.invalid');
  vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'test-key');
  mocks.create.mockImplementation((_url, _key, options) => options ? ({ auth: { setSession: mocks.setSession, updateUser: mocks.updateUser, signOut: mocks.signOut } }) : ({ auth: { resetPasswordForEmail: mocks.reset } }));
  window.history.replaceState(null, '', path);
  const { capturePasswordRecoveryFromLocation } = await import('../lib/passwordRecoveryBootstrap');
  const { captureShareTokenFromLocation } = await import('../lib/shareTokenBootstrap');
  capturePasswordRecoveryFromLocation();
  if (path.includes('type=recovery')) captureShareTokenFromLocation();
  const { default: AuthPage } = await import('../pages/AuthPage');
  render(<MemoryRouter initialEntries={[window.location.pathname + window.location.search]}><AuthPage /></MemoryRouter>);
}

describe('3SM password recovery', () => {
  it('requests a recovery link back to the canonical reset form', async () => {
    mocks.reset.mockResolvedValue({ error: null });
    await open('/auth/?forgot=1');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'racer@example.invalid' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reset link versturen' }));
    await waitFor(() => expect(mocks.reset).toHaveBeenCalledWith('racer@example.invalid', { redirectTo: `${location.origin}/auth/?reset=1` }));
    await screen.findByRole('button', { name: 'Inloggen', exact: true });
  });

  it.each(['/auth/', '/'])('handles genuine recovery callback landing at %s in an isolated client', async (path) => {
    mocks.setSession.mockResolvedValue({ data: { user: { email: 'racer@example.invalid' } }, error: null });
    mocks.updateUser.mockResolvedValue({ error: null });
    mocks.signOut.mockResolvedValue({ error: null });
    await open(`${path}#type=recovery&access_token=fixture-access&refresh_token=fixture-refresh`);
    expect(window.location.hash).toBe('');
    expect(mocks.create).toHaveBeenCalledTimes(2);
    expect(mocks.create.mock.calls[1][2].auth).toMatchObject({ persistSession: false, autoRefreshToken: false, detectSessionInUrl: false });
    expect(mocks.setSession).toHaveBeenCalledWith({ access_token: 'fixture-access', refresh_token: 'fixture-refresh' });
    const password = await screen.findByLabelText('Nieuw wachtwoord');
    fireEvent.change(password, { target: { value: 'fixture-password' } });
    fireEvent.change(screen.getByLabelText('Herhaal wachtwoord'), { target: { value: 'fixture-mismatch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Wachtwoord opslaan' }));
    expect(screen.getByRole('alert')).toHaveTextContent('komen niet overeen');
    expect(mocks.updateUser).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Herhaal wachtwoord'), { target: { value: 'fixture-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Wachtwoord opslaan' }));
    expect(await screen.findByText('Je wachtwoord is gewijzigd.')).toBeInTheDocument();
    expect(mocks.updateUser).toHaveBeenCalledWith({ password: 'fixture-password' });
    expect(mocks.signOut).toHaveBeenCalledWith({ scope: 'local' });
  });

  it.each(['/auth/?reset=1', '/auth/#error_code=otp_expired'])('does not use a normal login for missing or expired recovery on %s', async (path) => {
    await open(path);
    expect(screen.getByRole('alert')).toHaveTextContent('ongeldig of verlopen');
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.updateUser).not.toHaveBeenCalled();
  });

  it('shows no password fields if the auth server rejects the recovery session', async () => {
    mocks.setSession.mockResolvedValue({ data: { user: null }, error: { status: 401 } });
    await open('/auth/?reset=1#type=recovery&access_token=invalid&refresh_token=invalid');
    expect(await screen.findByRole('alert')).toHaveTextContent('ongeldig of verlopen');
    expect(screen.queryByLabelText('Nieuw wachtwoord')).toBeNull();
    expect(mocks.updateUser).not.toHaveBeenCalled();
  });

  it('leaves signup callbacks to the regular client', async () => {
    await open('/auth/#type=signup&access_token=fixture-access&refresh_token=fixture-refresh');
    expect(window.location.hash).toContain('type=signup');
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('heading', { name: 'INLOGGEN' })).toBeInTheDocument();
  });
});
