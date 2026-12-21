// Runs one server in its own process and reports its port to the benchmark.
import type { Framework } from "./servers"

import { servers } from "./servers"

const { port } = await servers[process.argv[2] as Framework]()

process.send!(port)
