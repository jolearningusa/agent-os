// Custom coding image contract on the platform host (CI1).
// Spec: docs/dsh_specs/dsh-coding-image.md "Custom-image contract (platform
// start)". Reuses the labels BYOC stamps on both platform images
// (docker/dsh/Dockerfile). Nothing here pulls: an image must already be on
// the host's Docker engine; `docker.inspectImage` is the only lookup.

export const CONTRACT_LABEL = 'io.agent-os.dsh.contract-version'
export const VERSION_LABEL = 'io.agent-os.dsh.version'

/** The contract reported by image labels: a whole non-negative integer, else null. */
export function contractVersionOf(labels) {
  const raw = labels?.[CONTRACT_LABEL]
  // 0 itself or a non-zero number without leading zeros: "01" is not a whole number.
  if (typeof raw !== 'string' || !/^(?:0|[1-9]\d*)$/.test(raw)) return null
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed <= 2147483647 ? parsed : null
}

/**
 * Judge an image the host already has, from its `docker image inspect` JSON.
 * `minContractVersion` is the floor (BYOC_MIN_CONTRACT_VERSION); 0 disables it.
 * Returns `{ error, contract }` with `error` unset when the image may start.
 */
export function contractOfImage(info, minContractVersion = 1) {
  if (!info || typeof info !== 'object') return { error: 'image_missing', contract: null }
  const labels = info.Config?.Labels ?? {}
  const contract = contractVersionOf(labels)
  const version = labels[VERSION_LABEL]
  if (contract === null || typeof version !== 'string' || !version.trim()) return { error: 'image_not_dsh', contract }
  const floor = Number.isSafeInteger(minContractVersion) && minContractVersion >= 0 ? minContractVersion : 1
  if (contract < floor) return { error: 'image_needs_upgrade', contract }
  return { contract }
}

/** Image id (sha256:...) of an inspect result, or null. */
export const imageIdOf = (info) => (typeof info?.Id === 'string' && info.Id ? info.Id : null)

/**
 * Inspect `ref` on the host and check the contract. Never throws and never
 * pulls. `error` is one of image_missing, image_not_dsh, image_needs_upgrade,
 * or docker_unavailable when Docker could not be asked.
 */
export async function inspectDshImage(docker, ref, minContractVersion = 1) {
  let info
  try { info = await docker.inspectImage(ref) } catch (err) {
    // The thrown message may carry the Docker path or host text: the
    // operator log keeps it, the caller only gets the stable code.
    return { error: 'docker_unavailable', contract: null, reason: err instanceof Error ? err.message : String(err) }
  }
  return { ...contractOfImage(info, minContractVersion), id: imageIdOf(info) }
}
