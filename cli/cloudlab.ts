import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { doctor, preview } from './infra.js'

export const commands = {
  'check dns': {
    file: 'scripts/verify-dns.py',
    description: 'Check public Plex DNS and HTTPS',
    usage: '',
  },
  'check vpn': {
    file: 'scripts/verify-download-vpn.py',
    description: 'Check download proxy and egress isolation',
    usage: '',
  },
  'check argo': {
    file: 'scripts/verify-argocd-network.ts',
    description: 'Probe TLS and network isolation',
    usage: '[settings]',
  },
  'check config': {
    file: 'scripts/verify-config-storage.ts',
    description: 'Probe retained config storage',
    usage: '[settings] [--dry-run|--verify|--verify-replacement|--initialize]',
  },
  'check smb': {
    file: 'scripts/verify-smb-storage.ts',
    description: 'Exercise real share I/O',
    usage: '[settings] [--large]',
  },
  'check runners': {
    file: 'scripts/verify-github-runners.py',
    description: 'Run an isolated runner probe',
    usage: '',
  },
  'backup verify': {
    file: 'scripts/verify-app-backup.py',
    description: 'Restore and inspect the latest R2 app snapshot',
    usage: '',
  },
  'backup state': {
    file: 'scripts/backup-state.ts',
    description: 'Back up and restore-test state',
    usage: '<external-repository>',
  },
  'backup offsite': {
    file: 'scripts/state-backup-offsite.py',
    description: 'Verify external state backup and copy offsite',
    usage: '',
  },
  'gitops check': {
    file: 'scripts/setup/check-gitops-platform.ts',
    description: 'Verify pinned platform charts',
    usage: '',
  },
  'gitops prepare': {
    file: 'scripts/prepare_values.py',
    description: 'Prepare private component values',
    usage: '<component> [options]',
  },
  'gitops configure': {
    file: 'cli/configure-gitops.ts',
    description: 'Bootstrap once or change private values',
    usage: '[settings] (--bootstrap | components) [--dry-run]',
  },
  'infra doctor': {
    handler: doctor,
    description: 'Check provisioning prerequisites',
    usage: '[settings]',
  },
  'infra preview': {
    handler: preview,
    description: 'Validate a saved Pulumi preview',
    usage: '<role> <settings> <preview> [review]',
  },
  'infra audit': {
    file: 'scripts/audit-allocation.py',
    requiresOciSdk: true,
    description: 'Audit tenancy allocations',
    usage: '[--replacement]',
  },
  'infra dns': {
    file: 'scripts/list-cloudflare-dns.py',
    description: 'List Cloudflare DNS records',
    usage: '',
  },
  'infra login': {
    file: 'scripts/auth-oci-admin.sh',
    description: 'Start temporary OCI administrator login',
    usage: '',
  },
  'setup bootstrap': {
    file: 'scripts/setup/prepare-bootstrap.ts',
    description: 'Prepare identity inputs',
    usage: '<settings> <domains>',
  },
  'setup guards': {
    file: 'scripts/setup/apply-kubernetes-guards.ts',
    description: 'Apply Kubernetes admission controls',
    usage: '<settings> [--network]',
  },
  'setup argo': {
    file: 'scripts/setup/bootstrap-argocd.ts',
    description: 'Bootstrap or verify Argo CD',
    usage: '<settings> [--dry-run|--install|--verify]',
  },
  'setup identity': {
    file: 'scripts/setup/backup-argocd-identity.ts',
    description: 'Back up Argo CD identity',
    usage: '<settings>',
  },
  'setup gitops': {
    file: 'scripts/setup/prepare-gitops.ts',
    description: 'Prepare or install GitOps credentials',
    usage: '<settings> [--prepare|--activate]',
  },
  'setup smb': {
    file: 'scripts/setup/prepare-smb-storage.ts',
    description: 'Prepare private SMB bindings',
    usage: '<settings>',
  },
  'setup vpn': {
    file: 'scripts/activate-download-vpn.ts',
    description: 'Manage the download gateway',
    usage: '<settings> [--dry-run|--deploy|--verify]',
  },
}

const root = resolve(__dirname, '..')
const help = (arg?: string) => arg === '--help' || arg === '-h'
function showHelp(group?: string) {
  console.log('Usage: cloudlab <group> <action> [arguments]\n')
  if (!group || group === 'gitops')
    console.log('Push to main to deploy Git changes. Argo CD syncs automatically.\n')
  for (const [name, command] of Object.entries(commands)) {
    if (!group || name.startsWith(`${group} `))
      console.log(`  ${name.padEnd(19)} ${command.description}`)
  }
  console.log('\nUse cloudlab <group> <action> --help for arguments.')
}

export function main([group, action, ...args]: string[]) {
  if (!group || help(group) || group === 'help') {
    showHelp()
    return 0
  }
  if (
    (!action || help(action)) &&
    Object.keys(commands).some((name) => name.startsWith(`${group} `))
  ) {
    showHelp(group)
    return 0
  }
  const name = `${group} ${action}`
  if (!Object.hasOwn(commands, name)) {
    console.error('Unknown Cloudlab command. Run cloudlab --help.')
    return 2
  }
  const command = commands[name as keyof typeof commands]
  const { description, usage } = command
  if (args.some(help)) {
    if (name !== 'gitops configure')
      console.log(`${description}\nUsage: cloudlab ${name} ${usage}`.trim())
    // Only the two argument parsers below implement their own offline help.
    if (name !== 'gitops prepare' && name !== 'gitops configure') return 0
    args = name === 'gitops prepare' && args[0] && !help(args[0]) ? [args[0], '--help'] : ['--help']
  }
  if (!usage && args.length) {
    console.error(`cloudlab ${name} takes no arguments.`)
    return 2
  }
  if ('handler' in command) return command.handler(args)
  const { file } = command
  const path = resolve(root, file)
  const python =
    'requiresOciSdk' in command
      ? resolve(homedir(), '.local/share/cloudlab-tools/oci/bin/python')
      : 'python3'
  const [binary, prefix] = file.endsWith('.ts')
    ? [process.execPath, ['run', path]]
    : file.endsWith('.py')
      ? [python, ['-B', path]]
      : [path, []]
  const result = spawnSync(binary, [...prefix, ...args], { cwd: root, stdio: 'inherit' })
  if (result.error) {
    console.error(`Could not start ${name}. See docs/operations.md#local-toolchain.`)
  }
  return result.status ?? 1
}

if (Bun.main === __filename) process.exitCode = main(process.argv.slice(2))
