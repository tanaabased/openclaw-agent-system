// Ordered migration names and SHA-256 checksums from the final pilot build.
export const sqlitePilotTag = 'sqlite-pilot-final';
export const sqlitePilotRevision = '788ced16cd29c2415a682bf4e78079ff8fe0d3c0';
export const pilotRecovery = `run Agent System install from ${sqlitePilotTag} before retrying`;

export const sqlitePilotHistory = {
  agent: [
    {
      name: '20261123213730_agent_records',
      hash: 'ad4dadb44a09b00ced4edd94608669e77c09b13a2e67529f6d2d7b5d27a4c25f',
    },
    {
      name: '20261123221501_workflow_state',
      hash: 'f1bd4ce3a5830a201d08a27a2065a31e49a2a785838262c63a36e1251bd953aa',
    },
    {
      name: '20261124015717_agent_pickup_enrollments',
      hash: 'a8c558d315a837691e4b8021a5f1749d7d08d64d4ad6d2854d4c78b1dbd562c0',
    },
    {
      name: '20261124062356_index_automation_report_retention',
      hash: '4975316b8be74ca3dfaf78731c7be99f56b2d8c2f7b764a76aa789daf716307f',
    },
    {
      name: '20261124214334_promote-report-state',
      hash: 'a1745b17356bde4ff529fbcfa1500c9f46eedf93014f5e2ebc9c6338db6719c3',
    },
    {
      name: '20261129133526_extract-github-identity-pins',
      hash: '6cf1ecf41ca6d8cfb88a263012edd125beb5a74cbd4ae83f8904d2406baf4b03',
    },
    {
      name: '20261129172353_extract-automation-registrations',
      hash: 'a57a5b682d780d6b6d2f72283f1b0993916b5a0bb10614d79ea3f85712f5f8d3',
    },
    {
      name: '20261129172354_extract-automation-threads',
      hash: 'e4cf5f8285d0caef6948c9452958a96033e098a67071eef7e168bf2ae15db792',
    },
    {
      name: '20261129172355_extract-automation-reports',
      hash: 'cceede40c88c595dade9ab38e1a1b4374824d6468005dbafece97b0ae4f0d3c5',
    },
    {
      name: '20261129182531_extract-intake-dispatch-journals',
      hash: '85fbff3e8ed69fd93558605e9276b99f941b8a0327aceb8ff5f11c0bba63ad23',
    },
    {
      name: '20261129220855_extract-pickup-enrollments',
      hash: '507639c72c0934989134c67247b57993b9b4da27a6999f274e84b3cf04dd0fdb',
    },
    {
      name: '20261129220856_extract-direct-entries',
      hash: 'b205c3144d151c005df36528a6a1227cc181fb88cdc195e23537b479ef9fcbfd',
    },
    {
      name: '20261129233106_extract-replies-and-notification-resets',
      hash: '1830b5a2faa812439f9a4c2bb19d8021e049e493d5bac09fe0fd8aa9cd134289',
    },
    {
      name: '20261130003325_rename-payload-columns-to-data',
      hash: '638eba687672179a374507e0a48162e4648dcc4b2025bd7e2a2d7e72524c3627',
    },
    {
      name: '20261130020651_agent-schedule-binding',
      hash: '7373940cb7060d8abea9b5075aedd2bbf20458adf7d43d6a5b183e423b62ba3d',
    },
  ],
  installation: [
    {
      name: '20261123221502_installation_state',
      hash: 'bf6cd3e3aea1fb3550d87502742f09f98858453e372b4edba6b0a03af8f11634',
    },
    {
      name: '20261124015723_remove_shared_pickup_enrollments',
      hash: '622d22a3ae20cfe8598f2fdd72927976d68488e10815fd1301ac203803a14b0a',
    },
    {
      name: '20261125030731_reserve-reply-publications',
      hash: '3f076c1814ffc77ba0e7a0c43d0dbe55e783cb1cbe9a0d8a14b239d85a36cba4',
    },
    {
      name: '20261128163537_codex_schedule_ownership',
      hash: '703acc1f05890eddb5422ab2175d0546430313b99ad49f2b69f2b438b8a9e4d7',
    },
    {
      name: '20261129154845_extract-managed-repositories',
      hash: 'af614c7382c89fdca4a058835709fd97384e06307313db38925020ef7586368e',
    },
    {
      name: '20261129172354_extract-automation-registrations',
      hash: 'a57a5b682d780d6b6d2f72283f1b0993916b5a0bb10614d79ea3f85712f5f8d3',
    },
    {
      name: '20261129172356_extract-automation-binding',
      hash: 'ed0e0c88a6a20db371fd460242e16714631750e4593f321f344c55e32ed24c84',
    },
    {
      name: '20261129182532_order-schedule-registrations',
      hash: '25051c865cbc184aa1ac75baf952c9fe34774bd3850ee0eefb75d308401b33b6',
    },
    {
      name: '20261129220855_extract-instance-identity',
      hash: '707fa29d8b222fe9df6a5cd6834909a5d0ee7a0f33470612d4877c525f011cb5',
    },
    {
      name: '20261129220856_extract-sidebar-placements',
      hash: 'bd7782bdb8170e738980f37e1a0327244fb8316c67849389494282d6ed67ef33',
    },
    {
      name: '20261129233110_extract-assignment-claims',
      hash: '708136f10fd3a0208139d4ca127a3988974c486f33a65026383407738611ab63',
    },
    {
      name: '20261130003323_rename-payload-columns-to-data',
      hash: '14fba6f18852c6955a97ab11e96bd17e9c5418b7b02531e8817a0b84bd2f38b6',
    },
    {
      name: '20261130020651_retire-installation-schedules',
      hash: 'c5a640ea3334b474e5ed0d002f385b7a1c159cf695d4d022fa518f1ed4f7803e',
    },
    {
      name: '20261130130127_codex_launcher',
      hash: '194df59c55da2faf938fbbf589bc819a2e60db59af947560a95565fa70e40658',
    },
    {
      name: '20261130161715_google_activations',
      hash: 'd722d75f2acbcbead16b0df502536227b8950a38e08c08eea5dc33c554c91f5e',
    },
  ],
};
