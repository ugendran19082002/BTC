import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** The afternoon flow skip card (owner, 11 Dec 2026): on by default; funding and volume each with its own figure; Save. */
const getFlowSkip = vi.fn();
const saveFlowSkip = vi.fn();
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getFlowSkip: (...a: unknown[]) => getFlowSkip(...a),
  saveFlowSkip: (...a: unknown[]) => saveFlowSkip(...a),
}));
const { FlowSkipCard, fromDraft } = await import('@/components/trade/FlowSkipCard');
const ON = { on: true, from: '13:00', to: '17:30', funding: { on: true, line: 0.6 }, volume: { on: true, ratio: 2.09 } };
const READING = { at: 1, funding: 0.74, volRatio: 1.32, inHours: true, skipCe: true, skipPe: false };

beforeEach(() => {
  getFlowSkip.mockReset(); saveFlowSkip.mockReset();
  getFlowSkip.mockResolvedValue({ setting: ON, reading: READING });
  saveFlowSkip.mockImplementation(async (setting) => ({ ok: true, setting }));
});

describe('Afternoon flow skip', () => {
  it('[critical] on by default; says funding, volume and what each side does now', async () => {
    render(<FlowSkipCard />);
    const sw = await screen.findByRole('switch', { name: /^Afternoon flow skip/ });
    expect(sw).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText(/From 13:00 to 17:30: no call while funding is 0.6 or more, no put while it is −0.6 or less; nothing while/)).toBeInTheDocument();
    expect(screen.getByLabelText('Flow skip now')).toHaveTextContent(/Now funding \+0.74 · volume 1.32×/);
    expect(within(document.querySelector('[data-side="CE"]') as HTMLElement).getByText('Skip')).toBeInTheDocument();
    expect(within(document.querySelector('[data-side="PE"]') as HTMLElement).getByText('Sells')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('[critical] hours, funding line and volume ratio are typed in; Save sends them', async () => {
    render(<FlowSkipCard />);
    fireEvent.change(await screen.findByLabelText('Flow skip from'), { target: { value: '13:30' } });
    fireEvent.change(screen.getByLabelText('Funding line'), { target: { value: '0.8' } });
    fireEvent.click(screen.getByRole('switch', { name: /^Volume surge check/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveFlowSkip).toHaveBeenCalledTimes(1));
    expect(saveFlowSkip.mock.calls[0]![0]).toEqual({ ...ON, from: '13:30', funding: { on: true, line: 0.8 }, volume: { on: false, ratio: 2.09 } });
  });

  it('switched off is sent off; a figure out of range is said and not sent', async () => {
    render(<FlowSkipCard />);
    fireEvent.change(await screen.findByLabelText('Volume ratio'), { target: { value: '0.5' } });
    expect(screen.getByRole('alert')).toHaveTextContent('The volume ratio is 1.1 to 10 times.');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Volume ratio'), { target: { value: '2.09' } });
    fireEvent.click(screen.getByRole('switch', { name: /^Afternoon flow skip/ }));
    expect(screen.getByText('Off: sales are made whatever funding and volume say.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveFlowSkip).toHaveBeenCalledWith({ ...ON, on: false }));
  });

  it('the draft check', () => {
    const d = { on: true, from: '13:00', to: '13:00', fundingOn: true, line: '0.6', volumeOn: true, ratio: '2' };
    expect(fromDraft(d).why).toMatch(/different times/);
    expect(fromDraft({ ...d, to: '17:30', line: '' }).why).toMatch(/funding line/);
  });

  it('with every account shown it points to each account\'s own tab', () => {
    render(<FlowSkipCard several />);
    expect(screen.getByText(/set on each account's own tab/)).toBeInTheDocument();
    expect(getFlowSkip).not.toHaveBeenCalled();
  });
});
