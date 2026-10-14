import neo4j from "neo4j-driver";

export function createNeo4jDriverFromEnv(): neo4j.Driver | null {
  const uri = process.env.NEO4J_URI?.trim();
  const user = process.env.NEO4J_USER?.trim();
  const password = process.env.NEO4J_PASSWORD;
  if (!uri || !user || password === undefined || password === "") {
    return null;
  }
  return neo4j.driver(uri, neo4j.auth.basic(user, password));
}

export function getNeo4jDatabase(): string {
  return process.env.NEO4J_DATABASE?.trim() || "neo4j";
}
