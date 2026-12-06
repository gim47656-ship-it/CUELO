// apply-core-patch-cli-test.ts 의 [O] 뒤 두 변형(이스케이프된 옛 Bun 본문).
// 실행(저장소에서): bun run patches/apply-core-patch-cli-test.ts 가 모든 부분을 함께 돌린다.
import { checkRoundtrips, finish, roundtrips } from "./apply-core-patch-cli-fixture";

checkRoundtrips(roundtrips.slice(2));
finish();
