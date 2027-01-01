# Basic QA scoreboard

Written by `python3 src/bento/qa_scoreboard.py` from the newest run file per platform. Don't edit it by hand.

Basic: 45/50 cases pass; 0/5 platforms are 10/10 on one build. Goal: 10/10 on all five, one build.

| Platform | B1 | B2 | B3 | B4 | B5 | B6 | B7 | B8 | B9 | B10 | Score | One build? |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| [gmail](gmail-2027-01-01-run4.md) | pass@7a643b8 | pass@7a643b8 | pass@7a643b8 | pass@7a643b8 | pass@7a643b8 | pass@7a643b8 | pass@7a643b8 | pass@7a643b8 | pass@a6c7d68 | pass@7a643b8 | 10/10 | no, mixed |
| [slack](slack-2027-01-01-run4.md) | pass@a6c7d68 | pass@a6c7d68 | pass@a6c7d68 | pass@a6c7d68+ad8e2bc | pass@a6c7d68 | pass@a6c7d68 | pass@a6c7d68 | pass@a6c7d68 | pass@a6c7d68+ad8e2bc | pass@a6c7d68 | 10/10 | no, mixed |
| [messenger](messenger-2027-01-01-run4.md) | pass@13fe23b | pass@13fe23b | pass@13fe23b+7a643b8 | pass@13fe23b | pass@13fe23b+7a643b8 | pass@13fe23b | pass@13fe23b | pass@13fe23b | pass@e3f0ad6 | pass@13fe23b | 10/10 | no, mixed |
| [linkedin](linkedin-2027-01-01-run4.md) | pending@unknown | pass@0314a20 | pass@0314a20 | pass@0314a20+ad8e2bc | pending@unknown | pending@unknown | pending@unknown | pass@0314a20 | pass@57d824e+8c48eb9 | pass@0314a20 | 6/10 | no, mixed |
| [messages](messages-2027-01-01-run2.md) | pass@90a28f3 | pass@90a28f3 | pass@90a28f3 | pass@90a28f3 | pass@90a28f3 | pass@90a28f3 | pass@90a28f3 | fail@90a28f3 | pass@90a28f3 | pass@90a28f3 | 9/10 | yes, 90a28f3 |

Each cell is the result and the commit it ran on. Two commits joined by `+` mean the case's steps ran on both; `unknown` means the run file doesn't say. A platform counts toward the goal only at 10/10 with every row on one build.
