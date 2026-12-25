import { createPublicKey } from 'node:crypto'
import * as oci from '@pulumi/oci'
import type * as pulumi from '@pulumi/pulumi'

export function validateOperatorPublicKey(value: string) {
  if (
    !value.startsWith('-----BEGIN PUBLIC KEY-----\n') &&
    !value.startsWith('-----BEGIN PUBLIC KEY-----\r\n')
  ) {
    throw new Error('The operator key must contain only a public SPKI PEM, never a private key.')
  }
  const key = createPublicKey(value)
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails?.modulusLength !== 2048) {
    throw new Error('The operator public key must be the reviewed 2048-bit RSA key.')
  }
  const canonical = key.export({ type: 'spki', format: 'pem' }).toString()
  if (value.replace(/\r\n/g, '\n').trim() !== canonical.trim()) {
    throw new Error('The public-key file must contain one canonical public key and nothing else.')
  }
  return canonical
}

export function createOperatorIdentity(
  idcsEndpoint: pulumi.Input<string>,
  publicKey: string,
  provider: oci.Provider,
  operatorEmail: pulumi.Input<string>,
) {
  const keyPem = validateOperatorPublicKey(publicKey).trim()
  const options = { provider, protect: true, retainOnDelete: true }
  const user = new oci.identity.DomainsUser(
    'cloudlab-operator',
    {
      idcsEndpoint,
      schemas: [
        'urn:ietf:params:scim:schemas:core:2.0:User',
        'urn:ietf:params:scim:schemas:oracle:idcs:extension:capabilities:User',
        'urn:ietf:params:scim:schemas:oracle:idcs:extension:user:User',
      ],
      userName: 'cloudlab-operator',
      displayName: 'Cloudlab operator',
      name: { givenName: 'Cloudlab', familyName: 'Operator' },
      active: true,
      forceDelete: false,
      emails: [
        { value: operatorEmail, primary: true, type: 'work' },
        { value: operatorEmail, primary: false, type: 'recovery' },
      ],
      urnietfparamsscimschemasoracleidcsextensioncapabilitiesUser: {
        canUseApiKeys: true,
        canUseConsole: false,
        canUseConsolePassword: false,
        canUseAuthTokens: false,
        canUseCustomerSecretKeys: false,
        canUseDbCredentials: false,
        canUseOauth2clientCredentials: false,
        canUseSmtpCredentials: false,
      },
      urnietfparamsscimschemasoracleidcsextensionuserUser: {
        bypassNotification: true,
        doNotShowGettingStarted: true,
        isFederatedUser: false,
      },
    },
    {
      ...options,
      additionalSecretOutputs: ['password', 'emails'],
      // Oracle expands schema URNs and never returns the creation-only notification switch.
      ignoreChanges: [
        'schemas',
        'urnietfparamsscimschemasoracleidcsextensionuserUser.bypassNotification',
      ],
    },
  )
  const group = new oci.identity.DomainsGroup(
    'cloudlab-operators',
    {
      idcsEndpoint,
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
      attributeSets: ['default', 'request'],
      attributes: 'members',
      displayName: 'cloudlab-operators',
      forceDelete: false,
      members: [{ type: 'User', value: user.id }],
    },
    { ...options, ignoreChanges: ['schemas'] },
  )
  const key = new oci.identity.DomainsApiKey(
    'cloudlab-operator-key',
    {
      idcsEndpoint,
      schemas: ['urn:ietf:params:scim:schemas:oracle:idcs:apikey'],
      key: keyPem,
      user: { value: user.id, ocid: user.ocid },
      description: 'Dedicated cloudlab operator signing key; rotate through reviewed IaC',
    },
    options,
  )
  return { user, group, key }
}
