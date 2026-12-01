/**
 * dsh-chat-preset — package entry.
 *
 * The package's product is its Cordis patch (`cordis.patch.yml`), which declares
 * the `chat` agent preset. This entry re-exports the only runtime row the preset
 * mounts, so the plugin can also be referenced as `dsh-chat-preset` itself.
 *
 * @module dsh-chat-preset
 */

export { apply, inject, name } from './zero-tools.js'
