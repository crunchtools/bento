# Basic QA scoreboard

Written by `python3 src/bento/qa_scoreboard.py` from the newest run file per platform. Don't edit it by hand.

Basic: 50/50 cases pass; 1/5 platforms are 10/10 on one build. Goal: 10/10 on all five, one build.

| Platform | B1 | B2 | B3 | B4 | B5 | B6 | B7 | B8 | B9 | B10 | Score | One build? |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| [gmail](gmail-2027-01-01-run5.md) | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | 10/10 | yes, 21da280 |
| [slack](slack-2027-01-01-run6.md) | pass@f569829 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | 10/10 | no, mixed |
| [messenger](messenger-2027-01-01-run6.md) | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@f569829 | 10/10 | no, mixed |
| [linkedin](linkedin-2027-01-01-run6.md) | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@f569829 | pass@f569829 | pass@21da280 | pass@21da280 | 10/10 | no, mixed |
| [messages](messages-2027-01-01-run4.md) | pass@f569829 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@21da280 | pass@f569829 | pass@21da280 | pass@21da280 | 10/10 | no, mixed |

Each cell is the result and the commit it ran on. Two commits joined by `+` mean the case's steps ran on both; `unknown` means the run file doesn't say. A platform counts toward the goal only at 10/10 with every row on one build.
