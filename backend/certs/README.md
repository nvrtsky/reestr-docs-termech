# Tochka TLS certificates

The runtime image installs the Russian Trusted Root CA and Russian Trusted Sub
CA required by Tochka. Both PEM files were downloaded on 2026-08-26 from the
official direct links listed in the [Tochka TLS instructions](https://developers.tochka.com/docs/tochka-api/certificate):

- [Russian Trusted Root CA](https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt): `aa800ef345422d6158c6fafe1c06c429dbda21c3df4bb1ccb45a920ec1111399`
- [Russian Trusted Sub CA](https://gu-st.ru/content/lending/russian_trusted_sub_ca_pem.crt): `fd52c38348eed5f01c2ee3fb364a1fde01d7c5c850bb29a645570106cc415b80`

The values are SHA-256 hashes of the tracked LF-normalized PEM files. Their
X.509 SHA-256 fingerprints are `D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31`
and `BB:BD:E2:10:3E:79:0B:99:9E:C6:2B:D0:3C:F6:25:A5:A2:E7:C3:16:E1:0A:FE:6A:49:0E:ED:EA:D8:B3:FD:9B`.

The Sub CA expires on 2027-03-06. Replace and re-verify the chain before that
date. Never bypass TLS verification if the chain expires or Tochka rotates it.
