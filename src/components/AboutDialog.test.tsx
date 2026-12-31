import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { openUrl } from '@tauri-apps/plugin-opener';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { notify } from '@/lib/notify';
import { desktopApi } from '@/api';
import AboutDialog, { GITHUB_RELEASES_URL, GITHUB_REPO_URL } from './AboutDialog';

vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: vi.fn(async () => undefined),
}));

vi.mock('@/lib/notify', () => ({
  notify: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

describe('AboutDialog external links', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(desktopApi, 'getAppVersion').mockResolvedValue('0.1.0');
  });

  it('opens GitHub repository and releases URLs via system browser opener', async () => {
    const onOpenChange = vi.fn();
    render(<AboutDialog open onOpenChange={onOpenChange} />);

    const repoButton = screen.getByRole('button', { name: /GitHub 仓库/ });
    const releasesButton = screen.getByRole('button', { name: /全部发行版/ });
    expect(repoButton.tagName).toBe('BUTTON');
    expect(releasesButton.tagName).toBe('BUTTON');

    fireEvent.click(repoButton);
    fireEvent.click(releasesButton);

    await waitFor(() => expect(openUrl).toHaveBeenCalledTimes(2));
    expect(vi.mocked(openUrl).mock.calls[0]?.[0]).toBe(GITHUB_REPO_URL);
    expect(vi.mocked(openUrl).mock.calls[1]?.[0]).toBe(GITHUB_RELEASES_URL);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(notify.error).not.toHaveBeenCalled();
  });

  it('shows an error notification and keeps the dialog open when openUrl fails', async () => {
    vi.mocked(openUrl).mockRejectedValueOnce(new Error('permission denied'));
    const onOpenChange = vi.fn();
    render(<AboutDialog open onOpenChange={onOpenChange} />);

    fireEvent.click(screen.getByRole('button', { name: /GitHub 仓库/ }));

    await waitFor(() => expect(notify.error).toHaveBeenCalledTimes(1));
    expect(notify.error).toHaveBeenCalledWith(expect.stringContaining('permission denied'));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});
