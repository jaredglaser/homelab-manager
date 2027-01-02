# Changelog

## [0.4.2](https://github.com/jaredglaser/homelab-manager/compare/v0.4.1...v0.4.2) (2027-01-02)


### Features

* **deploy:** cancel a running deploy or a waiting push ([#863](https://github.com/jaredglaser/homelab-manager/issues/863)) ([3c4f0ea](https://github.com/jaredglaser/homelab-manager/commit/3c4f0ea73fb2e37ac36039a80b8b12a0858d48c1))
* **deploy:** show what a running deploy is doing ([#862](https://github.com/jaredglaser/homelab-manager/issues/862)) ([c654d28](https://github.com/jaredglaser/homelab-manager/commit/c654d286705cbee4680d28e883c950fc71e4667a))


### Bug Fixes

* **deploy:** deploy every pushed stack after a restart ([#866](https://github.com/jaredglaser/homelab-manager/issues/866)) ([8c9f46b](https://github.com/jaredglaser/homelab-manager/commit/8c9f46b120ec58bda27c34f4c1f4f226f547e328))
* **deploy:** let long deploys and image updates finish ([#836](https://github.com/jaredglaser/homelab-manager/issues/836)) ([b5d2b95](https://github.com/jaredglaser/homelab-manager/commit/b5d2b956291cff2bba1d8b3659df7ff9df962d01))
* **stacks:** name newer versions that an image tag does not move to ([#822](https://github.com/jaredglaser/homelab-manager/issues/822)) ([fcbe80e](https://github.com/jaredglaser/homelab-manager/commit/fcbe80ee16a230ca429428ba5af299991008499c))
* **worker:** recover live data by itself after a database outage ([#828](https://github.com/jaredglaser/homelab-manager/issues/828)) ([04c02c3](https://github.com/jaredglaser/homelab-manager/commit/04c02c38e70dd10b3f986ffb04f16777720f2d9f))

## [0.4.1](https://github.com/jaredglaser/homelab-manager/compare/v0.4.0...v0.4.1) (2027-01-01)


### Features

* **deploy:** check that the host answers before an action starts ([#820](https://github.com/jaredglaser/homelab-manager/issues/820)) ([66c313d](https://github.com/jaredglaser/homelab-manager/commit/66c313d41553dda1d68fc9b302cb4caba6e9ff19))
* **docker:** ask before stopping or restarting a container ([#868](https://github.com/jaredglaser/homelab-manager/issues/868)) ([c9ac37a](https://github.com/jaredglaser/homelab-manager/commit/c9ac37a9505154f6c59938c8b0cba8e21a250bc9))
* **ui:** fit the stack page on phones with a warning that minimizes ([#826](https://github.com/jaredglaser/homelab-manager/issues/826)) ([5090891](https://github.com/jaredglaser/homelab-manager/commit/50908918a5a21a1b6aaae225cd4d98913c80a242))
* **zfs:** show the state of each pool and disk ([#821](https://github.com/jaredglaser/homelab-manager/issues/821)) ([ac0cbe3](https://github.com/jaredglaser/homelab-manager/commit/ac0cbe35039941bb60d8933843fef0cde761101f))


### Bug Fixes

* **agent:** bring container stats back after the socket proxy restarts ([#834](https://github.com/jaredglaser/homelab-manager/issues/834)) ([7a4b308](https://github.com/jaredglaser/homelab-manager/commit/7a4b308582d508df944f215f0265c10bad4c1959))
* **agent:** find the shell of a container that just started ([#819](https://github.com/jaredglaser/homelab-manager/issues/819)) ([77f3f49](https://github.com/jaredglaser/homelab-manager/commit/77f3f4925ca4890dd2a34680abcb960e4aa02cce))
* **agent:** refuse stacks that need an image build ([#831](https://github.com/jaredglaser/homelab-manager/issues/831)) ([4818863](https://github.com/jaredglaser/homelab-manager/commit/48188634b0779bf2d5797b02ac5556fba012470e))
* **agent:** use the stack's value for variables like HOSTNAME and HOME ([#824](https://github.com/jaredglaser/homelab-manager/issues/824)) ([bf18e5f](https://github.com/jaredglaser/homelab-manager/commit/bf18e5f7e158b151e52e8e954fc7eb77af2d0c06))
* **config:** leave the value out of the error for a wrong file path setting ([#816](https://github.com/jaredglaser/homelab-manager/issues/816)) ([6265387](https://github.com/jaredglaser/homelab-manager/commit/6265387ad633fb6d835b49a4e3352b70d0b39da1))
* **db:** open one connection pool per process ([#813](https://github.com/jaredglaser/homelab-manager/issues/813)) ([ea878dc](https://github.com/jaredglaser/homelab-manager/commit/ea878dce44b59b32852291d5ff8c0fb716acd9f0))
* **deploy:** mark interrupted deploys right after a restart ([#832](https://github.com/jaredglaser/homelab-manager/issues/832)) ([610c3af](https://github.com/jaredglaser/homelab-manager/commit/610c3af2643242d5775d95d183d3581bcee5f580))
* **docker:** fit an opened container on a phone screen ([#871](https://github.com/jaredglaser/homelab-manager/issues/871)) ([96ae402](https://github.com/jaredglaser/homelab-manager/commit/96ae402f44f516a6a906500317ebdc7652b85fa5))
* **docker:** let a swipe scroll container logs and the terminal ([#833](https://github.com/jaredglaser/homelab-manager/issues/833)) ([f524f63](https://github.com/jaredglaser/homelab-manager/commit/f524f635aac0c3595a3415258926790451192d5b))
* **docker:** show the close button of the logs and terminal window on phones ([#864](https://github.com/jaredglaser/homelab-manager/issues/864)) ([9c0fc7f](https://github.com/jaredglaser/homelab-manager/commit/9c0fc7f917586ed3ca1efb2d2f504c4db704c097))
* **docker:** stop an open log from keeping memory for every line ([#817](https://github.com/jaredglaser/homelab-manager/issues/817)) ([dd6f6fa](https://github.com/jaredglaser/homelab-manager/commit/dd6f6fa271fa2a43d10da0b62cbee5c01b34228a))
* **server:** stop at once when no page was opened ([#825](https://github.com/jaredglaser/homelab-manager/issues/825)) ([4097fb5](https://github.com/jaredglaser/homelab-manager/commit/4097fb52ddc3868fb66aedcc7948f9cb0014d9ff))
* **stacks:** say why a deploy failed ([#823](https://github.com/jaredglaser/homelab-manager/issues/823)) ([39676f6](https://github.com/jaredglaser/homelab-manager/commit/39676f629897410be3c6b5b76f6a5835269291b7))
* **terminal:** keep the prompt visible above the phone keyboard ([#870](https://github.com/jaredglaser/homelab-manager/issues/870)) ([15c1911](https://github.com/jaredglaser/homelab-manager/commit/15c19118cc92567b98b73ae358d92403e6f5f05b))
* **terminal:** say why a terminal failed and keep idle ones open ([#827](https://github.com/jaredglaser/homelab-manager/issues/827)) ([b2e752c](https://github.com/jaredglaser/homelab-manager/commit/b2e752c1481cbca1da450f77fd09f3534e12b382))

## [0.4.0](https://github.com/jaredglaser/homelab-manager/compare/v0.3.0...v0.4.0) (2026-12-31)


### ⚠ BREAKING CHANGES

* **stacks:** Before you update, check that the storage of the stacks repository is mounted. The first start records the repository it finds, and records an empty new one when the storage is missing. If that happened, follow "Start over" in the self-hosting guide once the storage is back.
* **zfs:** ZFS is no longer read through the Docker agent. Add each ZFS machine as a ZFS node on the Hosts page. WORKER_ZFS_ENABLED is removed. An agent without Docker now exits at startup.
* **zfs:** the worker no longer reads ZFS through the Docker agent. 054 rebuilds the ZFS rollups empty, and the refresh policy refills them from raw rows only in its own window (6 hours), so ZFS rollup history older than about 6 hours at upgrade is lost.
* **proxmox:** the worker no longer reads PROXMOX_HOST, PROXMOX_PORT, PROXMOX_TOKEN_ID, PROXMOX_TOKEN_SECRET, PROXMOX_ALLOW_SELF_SIGNED or WORKER_PROXMOX_ENABLED. An upgraded install must add its cluster on the Hosts page, under Proxmox clusters.
* **stats:** on upgrade, raw stats older than 24 hours are dropped without being rolled up, and the Proxmox rollups start empty. Other existing rollup rows are kept.
* **settings:** the stored values of the twelve display settings are deleted on upgrade, so every user starts from the defaults, and updateSetting rejects those keys.
* **agents:** agents older than 0.4.0 do not send the identity header, so every failure they report is shown as "something other than the agent answered". Upgrade the manager and every agent together.
* **agents:** sign the TLS enrollment challenge instead of sending a bearer token ([#612](https://github.com/jaredglaser/homelab-manager/issues/612))

### Features

* **agent:** give every agent error body a code ([#637](https://github.com/jaredglaser/homelab-manager/issues/637)) ([8cc9551](https://github.com/jaredglaser/homelab-manager/commit/8cc9551655af21e3abd2c67b74f41aba5e6ef2d3))
* **agents:** give agent route errors a code and render per-code operator copy ([#643](https://github.com/jaredglaser/homelab-manager/issues/643)) ([c3f2304](https://github.com/jaredglaser/homelab-manager/commit/c3f2304603a96c7fa9d3e52ed8c7e1c80e6f4e48))
* **agents:** report why an agent is not online ([#640](https://github.com/jaredglaser/homelab-manager/issues/640)) ([001037b](https://github.com/jaredglaser/homelab-manager/commit/001037b657f88ffa1678b729ba03a5eaef87553b))
* **agents:** sign the TLS enrollment challenge instead of sending a bearer token ([#612](https://github.com/jaredglaser/homelab-manager/issues/612)) ([b17b00f](https://github.com/jaredglaser/homelab-manager/commit/b17b00f61d7d10b146682f5cfbd745f8a699c6f5))
* **agents:** tell a proxy's answer apart from the agent's by an identity header ([#654](https://github.com/jaredglaser/homelab-manager/issues/654)) ([1ea6a8a](https://github.com/jaredglaser/homelab-manager/commit/1ea6a8a74a7b958743327a098fb4a8f516e7b166))
* **agent:** stream docker compose output over SSE when asked ([#651](https://github.com/jaredglaser/homelab-manager/issues/651)) ([a96ac26](https://github.com/jaredglaser/homelab-manager/commit/a96ac26d6cadf6cdb05de26bd9f5cc7619ac478b))
* **auth:** allow operators to mint and manage their own git tokens ([#599](https://github.com/jaredglaser/homelab-manager/issues/599)) ([4207b7d](https://github.com/jaredglaser/homelab-manager/commit/4207b7d25f6f0a8435571306656c627b8dd995d7))
* **auth:** say on the sign-in page why sign-in failed ([#771](https://github.com/jaredglaser/homelab-manager/issues/771)) ([da13f1b](https://github.com/jaredglaser/homelab-manager/commit/da13f1bca9297ff0ae0398d25e0ab1bcbab5e898))
* **deploy:** bound stored and returned deploy logs to 256 KiB ([#655](https://github.com/jaredglaser/homelab-manager/issues/655)) ([8688181](https://github.com/jaredglaser/homelab-manager/commit/8688181d70ec1552a01b079adb82bbcc10f26b31))
* **hosts:** confirm a plaintext enrollment before trusting the certificate it presents ([#613](https://github.com/jaredglaser/homelab-manager/issues/613)) ([e6d7d4a](https://github.com/jaredglaser/homelab-manager/commit/e6d7d4aab2a4c0e14ce4f53883db99ea7af9a22a))
* **hosts:** give the health and update flows failure codes ([#638](https://github.com/jaredglaser/homelab-manager/issues/638)) ([8486460](https://github.com/jaredglaser/homelab-manager/commit/84864607b635bb17f6ca6d4815658cb1d7907f91))
* **hosts:** set up Docker hosts and Proxmox on the Hosts page ([#733](https://github.com/jaredglaser/homelab-manager/issues/733)) ([fef42f4](https://github.com/jaredglaser/homelab-manager/commit/fef42f4354b29ece0bab7c48ae134493342b9f15))
* **hosts:** show the agent key before verification: compose embeds it, verify only provisions ([#602](https://github.com/jaredglaser/homelab-manager/issues/602)) ([09660da](https://github.com/jaredglaser/homelab-manager/commit/09660dad7474461700ced50c626e4d93aa37b8b3))
* **nav:** rename the Agents tab to Hosts ([#692](https://github.com/jaredglaser/homelab-manager/issues/692)) ([327e86f](https://github.com/jaredglaser/homelab-manager/commit/327e86ff313d4bc02825b3b9e705d080f54b5be3))
* **proxmox:** set up Proxmox connections on the Hosts page, with the token secret encrypted ([#709](https://github.com/jaredglaser/homelab-manager/issues/709)) ([6d3d31f](https://github.com/jaredglaser/homelab-manager/commit/6d3d31fc0730dae50195e284bbba9281ed57bf63))
* **proxmox:** show what is wrong under each field of the cluster form ([#783](https://github.com/jaredglaser/homelab-manager/issues/783)) ([af4c6be](https://github.com/jaredglaser/homelab-manager/commit/af4c6bed33abc2426d6f1df3d31974045b158eca))
* **server:** name the setting that is wrong instead of starting broken ([#806](https://github.com/jaredglaser/homelab-manager/issues/806)) ([9f137a0](https://github.com/jaredglaser/homelab-manager/commit/9f137a0c75112a73c0efc052a1059f4a55115f3b))
* **settings:** keep display preferences per user ([#674](https://github.com/jaredglaser/homelab-manager/issues/674)) ([c2d7544](https://github.com/jaredglaser/homelab-manager/commit/c2d7544ab550452659ed6217280d1128614b32d5))
* **stacks:** fit the stack page on a phone and ask before a teardown ([#759](https://github.com/jaredglaser/homelab-manager/issues/759)) ([980bad3](https://github.com/jaredglaser/homelab-manager/commit/980bad3ac00315d5fa3350a0a053995df4b1d9e6))
* **stacks:** refuse a stacks repository the app did not record ([#749](https://github.com/jaredglaser/homelab-manager/issues/749)) ([7f7e61b](https://github.com/jaredglaser/homelab-manager/commit/7f7e61b4477fd32d5dd6892f46912cbe317f9faf))
* **ui:** drag a bar between the ZFS pools and their charts ([#755](https://github.com/jaredglaser/homelab-manager/issues/755)) ([83856fa](https://github.com/jaredglaser/homelab-manager/commit/83856fa8d86469d1044a43aceb22b597937cee15))
* **ui:** limit the theme to the app color tokens and lock in conventions with lint rules and guard tests ([#739](https://github.com/jaredglaser/homelab-manager/issues/739)) ([0a0d1c9](https://github.com/jaredglaser/homelab-manager/commit/0a0d1c92f453fd86237b5d67da8b29fce67fb013))
* **ui:** say on every page when live data does not arrive ([#772](https://github.com/jaredglaser/homelab-manager/issues/772)) ([7c8c5a9](https://github.com/jaredglaser/homelab-manager/commit/7c8c5a93d845422502395c71e31f243d8cb6d02b))
* **zfs:** add the SSH read layer for ZFS nodes ([#715](https://github.com/jaredglaser/homelab-manager/issues/715)) ([1273550](https://github.com/jaredglaser/homelab-manager/commit/1273550cbb0146379ac247e07fad21929d55cef4))
* **zfs:** add ZFS nodes to the Hosts page ([#717](https://github.com/jaredglaser/homelab-manager/issues/717)) ([9665720](https://github.com/jaredglaser/homelab-manager/commit/96657200fcc833d07e0ff2acf63558af71302185))
* **zfs:** collect ZFS nodes over SSH in the worker ([#716](https://github.com/jaredglaser/homelab-manager/issues/716)) ([79d8f03](https://github.com/jaredglaser/homelab-manager/commit/79d8f0394cf53f3f1de607d2dd17712a47ed1e9c))
* **zfs:** remove ZFS from the Docker agent and the Add Host wizard ([#708](https://github.com/jaredglaser/homelab-manager/issues/708)) ([0297baa](https://github.com/jaredglaser/homelab-manager/commit/0297baae11b40f715d6d7b4002a233d0795c3a96))
* **zfs:** set up a ZFS node by pasting one block into a root shell ([#732](https://github.com/jaredglaser/homelab-manager/issues/732)) ([e6007fe](https://github.com/jaredglaser/homelab-manager/commit/e6007fea247c787c476a076446b23a11ee0bfa1a))


### Bug Fixes

* **agent:** accept a null exit code in the stack response ([#660](https://github.com/jaredglaser/homelab-manager/issues/660)) ([50421d5](https://github.com/jaredglaser/homelab-manager/commit/50421d5501ca22432f5a4d7eb17251fd6dd92753))
* **agent:** check every agent reply against its shared contract ([#750](https://github.com/jaredglaser/homelab-manager/issues/750)) ([d8b827f](https://github.com/jaredglaser/homelab-manager/commit/d8b827fb33917ad2376f66a1cd72a886ccba30d3))
* **agent:** give the agent image a healthcheck that works over HTTPS ([#704](https://github.com/jaredglaser/homelab-manager/issues/704)) ([afdd7e1](https://github.com/jaredglaser/homelab-manager/commit/afdd7e10b05e6e38a81bcc16a3af81b825067dad))
* **agent:** hand the stacks dir to the agent user before it starts ([#693](https://github.com/jaredglaser/homelab-manager/issues/693)) ([06131b4](https://github.com/jaredglaser/homelab-manager/commit/06131b455adcaa38e680511a6c5dbe4c0e41abb0))
* **agent:** keep the connection open while a slow deploy, stop or pull runs ([#763](https://github.com/jaredglaser/homelab-manager/issues/763)) ([3b1caf3](https://github.com/jaredglaser/homelab-manager/commit/3b1caf3ab9d7731bab2037a5ca2732f490f78011))
* **agent:** restrict plain HTTP to TLS enrollment endpoints; skip http:// agents in worker ([#600](https://github.com/jaredglaser/homelab-manager/issues/600)) ([90c3d7c](https://github.com/jaredglaser/homelab-manager/commit/90c3d7ccf673b3c8bc1513fe2d41f12841c5df0a))
* **agent:** spawn git once for the agent version, not per request ([#623](https://github.com/jaredglaser/homelab-manager/issues/623)) ([348de5c](https://github.com/jaredglaser/homelab-manager/commit/348de5c691ec8b774babd6b3faf5f8d5f789a2bd))
* **agents:** pin the host TLS cert on every agent call and enforce the seam ([#610](https://github.com/jaredglaser/homelab-manager/issues/610)) ([6166ee7](https://github.com/jaredglaser/homelab-manager/commit/6166ee7364205e4558a5c1dd6a99d4d87d366690))
* **agents:** report an agent update only when one ran, and flag one only when the agent's source changed ([#699](https://github.com/jaredglaser/homelab-manager/issues/699)) ([43a2d3d](https://github.com/jaredglaser/homelab-manager/commit/43a2d3d30392f34d3ecc68834475f54adea4a43c))
* **agents:** show user copy when the agent update call fails ([#667](https://github.com/jaredglaser/homelab-manager/issues/667)) ([01dddf6](https://github.com/jaredglaser/homelab-manager/commit/01dddf6fe369e19d5bd5d98c3b4bdc0265c18e64))
* **agents:** stop marking an online agent's version as stored ([#659](https://github.com/jaredglaser/homelab-manager/issues/659)) ([6718ddb](https://github.com/jaredglaser/homelab-manager/commit/6718ddb92486a6137d97fea42e6d5e48d471742a))
* **auth:** close terminals, logs and live data when their session ends ([#789](https://github.com/jaredglaser/homelab-manager/issues/789)) ([bb903e8](https://github.com/jaredglaser/homelab-manager/commit/bb903e894db3b21226fc932176fbddb87c2f3146))
* **auth:** declare every server function's roles in its middleware chain ([#670](https://github.com/jaredglaser/homelab-manager/issues/670)) ([483a9e1](https://github.com/jaredglaser/homelab-manager/commit/483a9e1803b11b90fbcac1a752e3364b13836314))
* **auth:** require a role on the four server functions that skipped it ([#669](https://github.com/jaredglaser/homelab-manager/issues/669)) ([5f8989e](https://github.com/jaredglaser/homelab-manager/commit/5f8989ece8740f816a47e5da598873cb2911ec5d))
* **ci:** check licenses with Bun and read AND in license expressions ([#748](https://github.com/jaredglaser/homelab-manager/issues/748)) ([4b124bf](https://github.com/jaredglaser/homelab-manager/commit/4b124bfbb2a62c92c374c2692a2b5988ab5c347b))
* **ci:** make the license check fail when it checks nothing ([#747](https://github.com/jaredglaser/homelab-manager/issues/747)) ([7321dfd](https://github.com/jaredglaser/homelab-manager/commit/7321dfdb7d34286c8d99b2ad26cd296ba8b35a40))
* **ci:** make the Pages demo deploy survive re-runs and listing lag ([#621](https://github.com/jaredglaser/homelab-manager/issues/621)) ([6e2c055](https://github.com/jaredglaser/homelab-manager/commit/6e2c05515bbdf81ceb695a087a8559b81896a81b))
* **clients:** read agent failures by contract instead of embedding their JSON ([#648](https://github.com/jaredglaser/homelab-manager/issues/648)) ([bdaa197](https://github.com/jaredglaser/homelab-manager/commit/bdaa197e3d3ecaf670472afd7d757165aeafe503))
* **copy:** name the real causes instead of blaming the database or the request ([#614](https://github.com/jaredglaser/homelab-manager/issues/614)) ([a680c18](https://github.com/jaredglaser/homelab-manager/commit/a680c18e13749327477a1e29620f537aa516ed8e))
* **copy:** stop naming controls the surface does not have ([#618](https://github.com/jaredglaser/homelab-manager/issues/618)) ([454dbe6](https://github.com/jaredglaser/homelab-manager/commit/454dbe6f9b38a81e3632339c4496b39d73b7e356))
* **database:** pages and the worker catch up after a database restart ([#713](https://github.com/jaredglaser/homelab-manager/issues/713)) ([67d130d](https://github.com/jaredglaser/homelab-manager/commit/67d130d576838ac3ac89db65e11b4533e33e2dcc))
* **database:** stop chart history reads deadlocking with the retention job ([#719](https://github.com/jaredglaser/homelab-manager/issues/719)) ([b547ea8](https://github.com/jaredglaser/homelab-manager/commit/b547ea8ffa5f86060085e20bcdb0b9f9b0bd5f69))
* **db:** guard deploy_history trigger and post_success with CHECK constraints ([#665](https://github.com/jaredglaser/homelab-manager/issues/665)) ([7c4ae1f](https://github.com/jaredglaser/homelab-manager/commit/7c4ae1f5054d33392b5e45d1f542e1c4d83b4ac3))
* **deploy:** do not call an image update failed while it still runs ([#805](https://github.com/jaredglaser/homelab-manager/issues/805)) ([ad44a9f](https://github.com/jaredglaser/homelab-manager/commit/ad44a9f7bfbd80492a8686bb6898ddd53d648844))
* **deploy:** keep an .env file the app did not write ([#804](https://github.com/jaredglaser/homelab-manager/issues/804)) ([67b602d](https://github.com/jaredglaser/homelab-manager/commit/67b602d3b75e145d1a8aa2d709614cb281eb400f))
* **docker:** keep container logs following after a restart ([#741](https://github.com/jaredglaser/homelab-manager/issues/741)) ([ccd0673](https://github.com/jaredglaser/homelab-manager/commit/ccd0673d9502bfd0e2221338fd132afc5985d674))
* **docker:** show a host as old 30 seconds after it stops reporting ([#766](https://github.com/jaredglaser/homelab-manager/issues/766)) ([39634de](https://github.com/jaredglaser/homelab-manager/commit/39634de7cdbf9d18ca5daa7df0c10da1bf48227e))
* **errors:** read an update failure code as the string it arrives as ([#762](https://github.com/jaredglaser/homelab-manager/issues/762)) ([2b1bc44](https://github.com/jaredglaser/homelab-manager/commit/2b1bc4406dabb010c015173c3105b0b5692db64b))
* **forms:** check input at the field and word every server refusal in the browser ([#701](https://github.com/jaredglaser/homelab-manager/issues/701)) ([89612bb](https://github.com/jaredglaser/homelab-manager/commit/89612bbdd69d1f06030cf49ab757ad546a22d56e))
* **git:** leave files alone that a commit of the app does not change ([#781](https://github.com/jaredglaser/homelab-manager/issues/781)) ([b1d19dd](https://github.com/jaredglaser/homelab-manager/commit/b1d19dd645be5b44317dcf0d12f0e5b87c669ace))
* **git:** record a failed deploy when a pushed compose file can't be read ([#712](https://github.com/jaredglaser/homelab-manager/issues/712)) ([b8a9c55](https://github.com/jaredglaser/homelab-manager/commit/b8a9c55b53b17794a4827536cfec3543fae4fdd4))
* **hosts:** agent restarts itself after TLS enrollment to unblock first-contact provisioning ([#605](https://github.com/jaredglaser/homelab-manager/issues/605)) ([f8e24b3](https://github.com/jaredglaser/homelab-manager/commit/f8e24b31c9f1a942ea993ccae8401b65f3bdd05d))
* **hosts:** answer Update agent at once and report the result on the host's row ([#705](https://github.com/jaredglaser/homelab-manager/issues/705)) ([8dd3730](https://github.com/jaredglaser/homelab-manager/commit/8dd373027bb427e1f254459f69d99b8f0c47b661))
* **hosts:** branch on the removal refusal code, not its message text ([#724](https://github.com/jaredglaser/homelab-manager/issues/724)) ([5293317](https://github.com/jaredglaser/homelab-manager/commit/5293317f5865e10c3abb73bac1bf4bd5bd546f8b))
* **hosts:** break the first-contact enrollment deadlock in the Add Host wizard ([#601](https://github.com/jaredglaser/homelab-manager/issues/601)) ([0750595](https://github.com/jaredglaser/homelab-manager/commit/0750595894342991656b16b881c2edc61707af89))
* **hosts:** enroll certificates in the background and confirm plain HTTP from the row ([#734](https://github.com/jaredglaser/homelab-manager/issues/734)) ([69f98a8](https://github.com/jaredglaser/homelab-manager/commit/69f98a851ac67061dad7792d8ed9a05f5fc91837))
* **hosts:** give every Hosts page modal one layout ([#740](https://github.com/jaredglaser/homelab-manager/issues/740)) ([9ca96a0](https://github.com/jaredglaser/homelab-manager/commit/9ca96a0ea6a6ba2b047cebc7f11d58201b9dbbee))
* **hosts:** retry provisioning when a self-restart loses the enroll response ([#617](https://github.com/jaredglaser/homelab-manager/issues/617)) ([b41a21a](https://github.com/jaredglaser/homelab-manager/commit/b41a21ab13b4874cc8ef50806a92ca03aa3e631c))
* **hosts:** show a failed removal in its dialog ([#764](https://github.com/jaredglaser/homelab-manager/issues/764)) ([881d67e](https://github.com/jaredglaser/homelab-manager/commit/881d67e0a21cdde475da4012a08f62b5fe7107e0))
* **hosts:** stop the shared host failure copy naming a control ([#642](https://github.com/jaredglaser/homelab-manager/issues/642)) ([0655157](https://github.com/jaredglaser/homelab-manager/commit/065515715b885daaaae7da2e5d315d704ed18db4))
* **image-updates:** leave images alone that did not come from a registry ([#760](https://github.com/jaredglaser/homelab-manager/issues/760)) ([18fcfe1](https://github.com/jaredglaser/homelab-manager/commit/18fcfe1ef97819af8b1e97bcaf152dabee6955a4))
* **image:** give the worker the agent channel the web already resolves ([#620](https://github.com/jaredglaser/homelab-manager/issues/620)) ([3114e49](https://github.com/jaredglaser/homelab-manager/commit/3114e4908e6a55817fda5eb6b29aacf35d110aa7))
* **mux:** stop leaking subscriptions, sessions and listeners on early teardown ([#676](https://github.com/jaredglaser/homelab-manager/issues/676)) ([c7d7be8](https://github.com/jaredglaser/homelab-manager/commit/c7d7be89d662de63a687cbe4d10900462d160ca0))
* **proxmox:** keep the cluster name on a port change and show failures at once ([#797](https://github.com/jaredglaser/homelab-manager/issues/797)) ([2238b7f](https://github.com/jaredglaser/homelab-manager/commit/2238b7f09dbe1c9f3886092197f00ef24f8fdbe4))
* **self-hosting:** fail fast on missing config, fix backup/restore and diagnostics, drop fixed container names ([#596](https://github.com/jaredglaser/homelab-manager/issues/596)) ([ae391c6](https://github.com/jaredglaser/homelab-manager/commit/ae391c60a967dca2c5278a7ef4e1d3f3dc1e4a60))
* **self-hosting:** make the guide and compose file work for new users ([#765](https://github.com/jaredglaser/homelab-manager/issues/765)) ([ac7108d](https://github.com/jaredglaser/homelab-manager/commit/ac7108d221c6540d100946c3d2f6db1e66a84758))
* **server-fns:** send state changes as POST, refuse cross-site calls and mark replies no-store ([#737](https://github.com/jaredglaser/homelab-manager/issues/737)) ([9f3cd9e](https://github.com/jaredglaser/homelab-manager/commit/9f3cd9ed3096f4f36e0882ed1f7b9d2869c02a83))
* **settings:** close the edit host dialog after a successful save ([#649](https://github.com/jaredglaser/homelab-manager/issues/649)) ([f4206fa](https://github.com/jaredglaser/homelab-manager/commit/f4206fa77f02332ec7f39cd1c51b2f27e82c727d))
* **settings:** queue host updates across the settings and host pages ([#666](https://github.com/jaredglaser/homelab-manager/issues/666)) ([30d6251](https://github.com/jaredglaser/homelab-manager/commit/30d6251fec67aa476fdd14f24d17d94c6702f128))
* **stacks:** pass every stack variable to the containers as typed ([#785](https://github.com/jaredglaser/homelab-manager/issues/785)) ([183a4d0](https://github.com/jaredglaser/homelab-manager/commit/183a4d065c21ebd689be261132bb1fb6b3e93e1c))
* **stacks:** say what is wrong in the drift warning on a stack's page ([#810](https://github.com/jaredglaser/homelab-manager/issues/810)) ([ee4a127](https://github.com/jaredglaser/homelab-manager/commit/ee4a1277aab0123283fb6cf09b7b7b61cac38c7d))
* **stacks:** show stack drift when a host never answers ([#743](https://github.com/jaredglaser/homelab-manager/issues/743)) ([8bb45f1](https://github.com/jaredglaser/homelab-manager/commit/8bb45f1450f3a68a1404f1ef504946ac2cef3f48))
* **stats:** keep live numbers, container lists and update results right on every open page ([#752](https://github.com/jaredglaser/homelab-manager/issues/752)) ([ae96dd0](https://github.com/jaredglaser/homelab-manager/commit/ae96dd00d86299e26fcc087c7aa6026956a7c490))
* **stats:** real Proxmox rates, the worker's Proxmox state, and retention in a migration ([#707](https://github.com/jaredglaser/homelab-manager/issues/707)) ([b1df34e](https://github.com/jaredglaser/homelab-manager/commit/b1df34e9bc1d509aa73748956c66fab06e00e6cf))
* **ui:** keep a modal open while its action is in flight ([#650](https://github.com/jaredglaser/homelab-manager/issues/650)) ([75040ec](https://github.com/jaredglaser/homelab-manager/commit/75040ecc0e44f3038ef890538494e7efaa74f936))
* **ui:** keep table layout and shell choice in each browser ([#672](https://github.com/jaredglaser/homelab-manager/issues/672)) ([897b3eb](https://github.com/jaredglaser/homelab-manager/commit/897b3eb9f53c1a5429b16b43ef6b6931fd64443e))
* **ui:** line up the rows of nested tables with their headings ([#790](https://github.com/jaredglaser/homelab-manager/issues/790)) ([6a13f69](https://github.com/jaredglaser/homelab-manager/commit/6a13f69eb795ba00f7b424238453001033c70c26))
* **ui:** open the guide of the running version ([#769](https://github.com/jaredglaser/homelab-manager/issues/769)) ([afcedc2](https://github.com/jaredglaser/homelab-manager/commit/afcedc210950f75c48ff17120164fd3868b1a12b))
* **ui:** say when copying failed ([#786](https://github.com/jaredglaser/homelab-manager/issues/786)) ([ddb7182](https://github.com/jaredglaser/homelab-manager/commit/ddb71828cf11e9095b91aa13e9d7fed2a798ba03))
* **ui:** show every control a role cannot use disabled with the reason ([#671](https://github.com/jaredglaser/homelab-manager/issues/671)) ([60ecc88](https://github.com/jaredglaser/homelab-manager/commit/60ecc88bcb668de452c4e9ae59d7185284fd4bc3))
* **ui:** show the chart hour, the usual container ID, and table rows and ZFS pools on phones ([#753](https://github.com/jaredglaser/homelab-manager/issues/753)) ([8ba529b](https://github.com/jaredglaser/homelab-manager/commit/8ba529b5c2ff19afd2d2212b37802f87a15148db))
* **zfs:** say what to do after a refused key and remove everything from a node ([#773](https://github.com/jaredglaser/homelab-manager/issues/773)) ([7f4e070](https://github.com/jaredglaser/homelab-manager/commit/7f4e070d368529f97af74b7ebacdde8d1c47f65c))


### Performance Improvements

* **charts:** use far less CPU while a live page is open ([#803](https://github.com/jaredglaser/homelab-manager/issues/803)) ([b6c83cc](https://github.com/jaredglaser/homelab-manager/commit/b6c83cc66118806edaa52fb5d9d3a3f971ad90d4))


### Miscellaneous Chores

* **deps-dev:** Bump @happy-dom/global-registrator from 20.14.6 to 21.0.4 ([#683](https://github.com/jaredglaser/homelab-manager/issues/683)) ([6588a92](https://github.com/jaredglaser/homelab-manager/commit/6588a92a9f614e2351a6a75f43b37dddb1e8672d))

## [0.3.0](https://github.com/jaredglaser/homelab-manager/compare/v0.2.4...v0.3.0) (2026-11-03)


### ⚠ BREAKING CHANGES

* **agents:** the deployable agent-updater sidecar workspace and its environment variables are removed. Agent image update detection and apply move into the manager; migration 040 replaces the `agent_updater_*` columns with `agent_image_digest` / `agent_out_of_date`.

### Features

* **agents:** dev-specific message when the update trigger is unavailable ([#576](https://github.com/jaredglaser/homelab-manager/issues/576)) ([71bdd9b](https://github.com/jaredglaser/homelab-manager/commit/71bdd9bee9977dcd9cb1029a581841aa7829da80))
* **agents:** manager-driven agent updates without the agent-updater sidecar ([#580](https://github.com/jaredglaser/homelab-manager/issues/580)) ([c709748](https://github.com/jaredglaser/homelab-manager/commit/c709748a170848247611ed1ac9071218f0b80234))
* **hosts:** agent-generated TLS enrollment ([#582](https://github.com/jaredglaser/homelab-manager/issues/582)) ([6054d9b](https://github.com/jaredglaser/homelab-manager/commit/6054d9b0e807b7679c63f954dbed2f6e8eb61601))
* **image-updates:** manual update checks and verdict hardening ([#588](https://github.com/jaredglaser/homelab-manager/issues/588)) ([c158916](https://github.com/jaredglaser/homelab-manager/commit/c1589161860a4f6762ea581a6e68928e3cab2de3))
* **image-updates:** server-side scheduled refresher with persisted update state ([#587](https://github.com/jaredglaser/homelab-manager/issues/587)) ([3b78c82](https://github.com/jaredglaser/homelab-manager/commit/3b78c8298b0bab32123a1fa93f061280f9e469d4))
* **inventory:** persist container image digests ([#572](https://github.com/jaredglaser/homelab-manager/issues/572)) ([c2e09fb](https://github.com/jaredglaser/homelab-manager/commit/c2e09fb9488adb637bb3b728dc37322254d43768))
* **stacks:** registry update checks for stack images ([#573](https://github.com/jaredglaser/homelab-manager/issues/573)) ([b9be47a](https://github.com/jaredglaser/homelab-manager/commit/b9be47a622259611b2cdcfbf910276eb0413de16))
* **stacks:** update info icon and release notes dialog ([#574](https://github.com/jaredglaser/homelab-manager/issues/574)) ([884dfd4](https://github.com/jaredglaser/homelab-manager/commit/884dfd430b1ff5a48c99dfed081bd9b6e76d8026))


### Bug Fixes

* **agent:** drop zero-sentinel docker stats frames ([#577](https://github.com/jaredglaser/homelab-manager/issues/577)) ([a02bfb0](https://github.com/jaredglaser/homelab-manager/commit/a02bfb005cb53db2072dfa8d45237bc0a15dc2f7))
* **auth:** authenticate docker-exec WebSocket upgrade and enforce endpoint auth via lint ([#579](https://github.com/jaredglaser/homelab-manager/issues/579)) ([62045d1](https://github.com/jaredglaser/homelab-manager/commit/62045d1bedff672253ea91eb7bd9527145534140))
* **docker:** exclude secrets and local-only paths from the build context ([#578](https://github.com/jaredglaser/homelab-manager/issues/578)) ([50d09c5](https://github.com/jaredglaser/homelab-manager/commit/50d09c5654796dfe0919b5e24ded56c697e7c8f0))
* **mux:** mark stream-fed queries fetch-less with skipToken ([#558](https://github.com/jaredglaser/homelab-manager/issues/558)) ([b8baa35](https://github.com/jaredglaser/homelab-manager/commit/b8baa35738e65a2fa733226463cc577a4c9f2788))


### Performance Improvements

* **test:** run test:all across parallel bun test shards ([#590](https://github.com/jaredglaser/homelab-manager/issues/590)) ([ef275c9](https://github.com/jaredglaser/homelab-manager/commit/ef275c92a300da5864be2edac0bb540d9b77080f))
* **ui:** pause modal content while the dialog exit transition runs ([#557](https://github.com/jaredglaser/homelab-manager/issues/557)) ([ed2f359](https://github.com/jaredglaser/homelab-manager/commit/ed2f3598d58c33c9b8bbd90997c1c02d5a9b7f92))

## [0.2.4](https://github.com/jaredglaser/homelab-manager/compare/v0.2.3...v0.2.4) (2026-10-16)


### Performance Improvements

* **ui:** shared rAF ticker for sparklines with a CSS pulse dot ([#553](https://github.com/jaredglaser/homelab-manager/issues/553)) ([1608eb3](https://github.com/jaredglaser/homelab-manager/commit/1608eb3646c3246210558b54a2412b127509a060))

## [0.2.3](https://github.com/jaredglaser/homelab-manager/compare/v0.2.2...v0.2.3) (2026-10-15)


### Features

* **docker:** unify container service identity on the label-derived service key ([#551](https://github.com/jaredglaser/homelab-manager/issues/551)) ([bf09e34](https://github.com/jaredglaser/homelab-manager/commit/bf09e348f122236e3c94ebce2d38fa7e0ec76cae))


### Bug Fixes

* **ci:** retry transient GitHub API errors in CI scripts ([#545](https://github.com/jaredglaser/homelab-manager/issues/545)) ([88b4281](https://github.com/jaredglaser/homelab-manager/commit/88b4281f8309595e94c8357de9d18dd22abd68d6))
* **docker:** register container identity from inventory events and backfill orphaned service keys ([#541](https://github.com/jaredglaser/homelab-manager/issues/541)) ([d98f93c](https://github.com/jaredglaser/homelab-manager/commit/d98f93c059d701bf1c307f6360c4ae552b704db8))
* **docker:** stop shell select trigger from overlapping modal header tabs ([#542](https://github.com/jaredglaser/homelab-manager/issues/542)) ([d2b64b0](https://github.com/jaredglaser/homelab-manager/commit/d2b64b0a0118388e21dba604038f1edce81d3bea))

## [0.2.2](https://github.com/jaredglaser/homelab-manager/compare/v0.2.1...v0.2.2) (2026-10-14)


### Features

* **agents:** manual-only agent updates triggered from the manager ([#494](https://github.com/jaredglaser/homelab-manager/issues/494)) ([20323d9](https://github.com/jaredglaser/homelab-manager/commit/20323d93822297692e7b55fa5e1497ba49bf8986))
* **agents:** overview UI with per-agent update and stale sidecar detection ([#495](https://github.com/jaredglaser/homelab-manager/issues/495)) ([510c02e](https://github.com/jaredglaser/homelab-manager/commit/510c02e58f8d8e3cfea30c68ad665001112eb61a))
* **hosts:** agents inventory API with live status and version per agent ([#492](https://github.com/jaredglaser/homelab-manager/issues/492)) ([a7afc9d](https://github.com/jaredglaser/homelab-manager/commit/a7afc9d02ea5c03c0889a2fe498a1f7bd3173c6b))
* **mock:** serve stats topics over the mock mux with drop bursts, drop their SSE branches ([#524](https://github.com/jaredglaser/homelab-manager/issues/524)) ([f2f9284](https://github.com/jaredglaser/homelab-manager/commit/f2f92842e496f3aa83415fba4a63f3432cafab15))
* **mux:** add bulk-class drop policy with dropped frame emission ([#522](https://github.com/jaredglaser/homelab-manager/issues/522)) ([5528c6a](https://github.com/jaredglaser/homelab-manager/commit/5528c6a3462851fcde8e4e662dfdd3c7aa289165))
* **mux:** add dropped frame kind and stats topic adapters ([#520](https://github.com/jaredglaser/homelab-manager/issues/520)) ([520cd70](https://github.com/jaredglaser/homelab-manager/commit/520cd70187677155408979a414f51d0fabff5959))
* **mux:** move settings and stack-status onto the mux as control topics ([#527](https://github.com/jaredglaser/homelab-manager/issues/527)) ([a87e88d](https://github.com/jaredglaser/homelab-manager/commit/a87e88d66a8ff0a5f00c6984ebc05b7e57649204))
* **mux:** one WebSocket for all live streams with Query-backed subscriptions ([#510](https://github.com/jaredglaser/homelab-manager/issues/510)) ([57719f8](https://github.com/jaredglaser/homelab-manager/commit/57719f8d50370910c17e9f784bfe4d8401016da1))
* **mux:** replace the 20-topic hard cap with a 250-topic session circuit breaker ([#516](https://github.com/jaredglaser/homelab-manager/issues/516)) ([ca6206c](https://github.com/jaredglaser/homelab-manager/commit/ca6206c68765fabe6c774084c4b74886be337574))
* **mux:** rewire useTimeSeriesStream onto the WS mux ([#523](https://github.com/jaredglaser/homelab-manager/issues/523)) ([a97a78c](https://github.com/jaredglaser/homelab-manager/commit/a97a78cf386218c74cee4ab732693c357bf710a6))
* **mux:** stats-migration layer integration and verification ([#525](https://github.com/jaredglaser/homelab-manager/issues/525)) ([b65941e](https://github.com/jaredglaser/homelab-manager/commit/b65941ed5833567df64737fde91e9db4da3a6f1e))
* **mux:** surface subscribe rejections in the UI ([#519](https://github.com/jaredglaser/homelab-manager/issues/519)) ([cef4d28](https://github.com/jaredglaser/homelab-manager/commit/cef4d28bb0e2d6122896c0f8422a261a043dd5f4))
* **mux:** warn once when many log viewers are open ([#518](https://github.com/jaredglaser/homelab-manager/issues/518)) ([a9c5400](https://github.com/jaredglaser/homelab-manager/commit/a9c5400b511aca01e3d672c13486fc0eb3677e3f))


### Bug Fixes

* **agents:** digest-pinned update targets, sidecar self-recreate, health window from image config ([#496](https://github.com/jaredglaser/homelab-manager/issues/496)) ([59af4ce](https://github.com/jaredglaser/homelab-manager/commit/59af4ce7ff2afec0e4b53646c4860fdc25b75181))
* **mux:** buffer early messages until the session registers ([#539](https://github.com/jaredglaser/homelab-manager/issues/539)) ([e79960a](https://github.com/jaredglaser/homelab-manager/commit/e79960a9c06ceab4778e8d25a71a1f39d78943c1))
* **timeseries:** merge overlapping series batches instead of appending ([#526](https://github.com/jaredglaser/homelab-manager/issues/526)) ([46b4cae](https://github.com/jaredglaser/homelab-manager/commit/46b4caefa66cca955e74cacdd0f4d3995d5c0c10))

## [0.2.1](https://github.com/jaredglaser/homelab-manager/compare/v0.2.0...v0.2.1) (2026-10-10)


### Bug Fixes

* **ci:** version-impact comment follows release-please's actual release rules ([#514](https://github.com/jaredglaser/homelab-manager/issues/514)) ([6313218](https://github.com/jaredglaser/homelab-manager/commit/6313218482fd3f31597b683520ff2930dba11f70))
