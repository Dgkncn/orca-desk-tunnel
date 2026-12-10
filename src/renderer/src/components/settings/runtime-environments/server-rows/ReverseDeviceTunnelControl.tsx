import { useEffect, useState } from 'react'
import type { ManagedEnvironmentTunnelSnapshot } from '../../../../../../shared/device-tunnel/device-tunnel-client-types'
import { Button } from '../../../ui/button'

type ReverseDeviceTunnelControlProps = {
  environmentId: string
  endpoint: string | null
}

export function ReverseDeviceTunnelControl({
  environmentId,
  endpoint
}: ReverseDeviceTunnelControlProps): React.JSX.Element | null {
  const api = window.api.runtimeEnvironments.deviceTunnel
  const [snapshot, setSnapshot] = useState<ManagedEnvironmentTunnelSnapshot | null>(null)
  const [pinDraft, setPinDraft] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!api) {
      return
    }
    let cancelled = false
    void api.getSnapshot(environmentId).then((initial) => {
      if (!cancelled) {
        setSnapshot(initial)
        setPinDraft(initial.certFingerprint ?? '')
      }
    })
    const unsubscribe = api.onSnapshotsChanged((all) => {
      const next = all[environmentId]
      if (!cancelled && next) {
        setSnapshot(next)
      }
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [api, environmentId])

  if (!api || !snapshot) {
    return null
  }

  const isWss = Boolean(endpoint && /^wss:|^https:/i.test(endpoint))
  const status = snapshot.status
  const statusBadge =
    status.state === 'ready'
      ? `Online (${status.hostAlias})`
      : status.state === 'connecting'
        ? 'Connecting…'
        : status.state === 'reconnecting'
          ? `Reconnecting (${status.lastError})`
          : status.state === 'error'
            ? `Error: ${status.message}`
            : 'Off'

  const toggleEnabled = async (): Promise<void> => {
    setSaving(true)
    try {
      const updated = await api.updateConfig({
        environmentId,
        patch: {
          enabled: !snapshot.enabled,
          certFingerprint: pinDraft.trim() || null
        }
      })
      setSnapshot(updated)
    } finally {
      setSaving(false)
    }
  }

  const savePin = async (): Promise<void> => {
    setSaving(true)
    try {
      const updated = await api.updateConfig({
        environmentId,
        patch: { certFingerprint: pinDraft.trim() || null }
      })
      setSnapshot(updated)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-2 border-t border-border pt-2">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="font-medium text-foreground">
            Reverse Local-PC Tunnel (Cloud Agents Control This PC)
          </div>
          <div className="truncate text-muted-foreground">Status: {statusBadge}</div>
        </div>
        <Button
          type="button"
          size="xs"
          variant={snapshot.enabled ? 'outline' : 'default'}
          disabled={saving}
          onClick={() => void toggleEnabled()}
        >
          {snapshot.enabled ? 'Disable' : 'Enable'}
        </Button>
      </div>
      {isWss ? (
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={pinDraft}
            onChange={(e) => setPinDraft(e.target.value)}
            placeholder="Optional self-signed TLS SHA-256 fingerprint (AA:BB:...)"
            className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-2 font-mono text-2xs text-foreground"
          />
          {pinDraft.trim() !== (snapshot.certFingerprint ?? '') ? (
            <Button type="button" size="xs" variant="ghost" disabled={saving} onClick={() => void savePin()}>
              Save Pin
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
