import { join } from 'node:path';

/** Configuration for one host-owned OpenShell gateway. */
export function gatewayConfiguration({ name, address, port, tls, endpoint }: {
  name: string; address: string; port: number; tls: string; endpoint: string;
}): string {
  const quoteJson = JSON.stringify;
  return `[openshell]
version = 2
[openshell.gateway]
name = ${quoteJson(name)}
bind_address = ${quoteJson(`${address}:${port}`)}
compute_driver = "docker"
guest_tls_ca = ${quoteJson(join(tls, 'ca.crt'))}
guest_tls_cert = ${quoteJson(join(tls, 'client/tls.crt'))}
guest_tls_key = ${quoteJson(join(tls, 'client/tls.key'))}
[openshell.gateway.tls]
cert_path = ${quoteJson(join(tls, 'server/tls.crt'))}
key_path = ${quoteJson(join(tls, 'server/tls.key'))}
client_ca_path = ${quoteJson(join(tls, 'ca.crt'))}
[openshell.gateway.mtls_auth]
enabled = true
[openshell.gateway.gateway_jwt]
signing_key_path = ${quoteJson(join(tls, 'jwt/signing.pem'))}
public_key_path = ${quoteJson(join(tls, 'jwt/public.pem'))}
kid_path = ${quoteJson(join(tls, 'jwt/kid'))}
gateway_id = ${quoteJson(name)}
[openshell.drivers.docker]
sandbox_runtime_image = "ghcr.io/nvidia/openshell/sandbox:0.1.2"
supervisor_image = "ghcr.io/nvidia/openshell/supervisor:0.1.2"
image_pull_policy = "if_not_present"
sandbox_label = ${quoteJson(name)}
grpc_endpoint = ${quoteJson(endpoint)}
app_armor_profile = "Unconfined"
`;
}
