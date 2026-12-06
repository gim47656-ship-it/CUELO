// apply-core-patch-cli-test.ts 의 [O] 앞 두 변형(Node 적용 -> Bun 되돌림, Bun 적용 -> Node 되돌림).
// 실행(저장소에서): bun run patches/apply-core-patch-cli-test.ts 가 모든 부분을 함께 돌린다.
import { checkRoundtrips, finish, roundtrips } from "./apply-core-patch-cli-fixture";

checkRoundtrips(roundtrips.slice(0, 2));
finish();
