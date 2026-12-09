export async function createCoordinatorStore(database, databaseName) {
  const statuses = database.collection("_campus_node_status");
  await statuses.createIndex({ checkedAt: 1 }, { name: "node_status_checked_at" });

  return {
    async recordNodeStatus(status) {
      await statuses.updateOne(
        { _id: status.name },
        { $set: { ...status, checkedAt: new Date().toISOString() } },
        { upsert: true }
      );
    },

    async getDatabaseStatus() {
      try {
        await database.command({ ping: 1 });
        return { name: databaseName, online: true };
      } catch {
        return { name: databaseName, online: false };
      }
    },

    async getReplicaStatus() {
      const sampledAt = new Date().toISOString();
      try {
        const status = await database.admin().command({ replSetGetStatus: 1 });
        const members = status.members || [];
        const primary = members.find((member) => member.state === 1);
        const voters = members.filter((member) => member.votes !== 0);
        const majority = Math.floor(voters.length / 2) + 1;
        const healthyMembers = members.filter((member) => member.health === 1).length;
        const healthyDataVoters = voters.filter((member) => member.health === 1 && member.state !== 7).length;
        const primaryOptime = primary?.optimeDate?.getTime();
        return {
          available: true,
          setName: status.set,
          sampledAt,
          primary: primary?.name || null,
          healthyMembers,
          votingMembers: voters.length,
          majorityRequired: majority,
          writeAvailable: Boolean(primary) && healthyDataVoters >= majority,
          nodes: members.map((member) => {
            const host = String(member.name || "unknown");
            const memberOptime = member.optimeDate?.getTime();
            return {
              name: host.split(":")[0],
              host,
              online: member.health === 1,
              state: member.stateStr || "UNKNOWN",
              primary: member.state === 1,
              lagMs: primary && member.state === 2 &&
                Number.isFinite(primaryOptime) && Number.isFinite(memberOptime)
                ? Math.max(0, primaryOptime - memberOptime)
                : null
            };
          })
        };
      } catch {
        try {
          const hello = await database.admin().command({ hello: 1 });
          const hosts = hello.hosts || hello.passives || [];
          return {
            available: true,
            setName: hello.setName || null,
            sampledAt,
            primary: hello.primary || null,
            healthyMembers: null,
            votingMembers: hosts.length || null,
            majorityRequired: hosts.length ? Math.floor(hosts.length / 2) + 1 : null,
            writeAvailable: null,
            nodes: hosts.map((host) => ({
              name: String(host).split(":")[0],
              host,
              online: null,
              state: host === hello.primary ? "PRIMARY" : "UNKNOWN",
              primary: host === hello.primary,
              lagMs: null
            }))
          };
        } catch {
          return {
            available: false,
            setName: null,
            sampledAt,
            primary: null,
            healthyMembers: null,
            votingMembers: null,
            majorityRequired: null,
            writeAvailable: false,
            nodes: []
          };
        }
      }
    }
  };
}
