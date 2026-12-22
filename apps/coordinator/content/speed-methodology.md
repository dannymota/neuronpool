Every number on the [Speed page](/benchmarks) comes from real requests answered by network computers. None come from a lab.

## The Numbers

| Number | What it means |
| --- | --- |
| Computers | How many are online now with that model. Online means we heard from it in the last two and a half minutes |
| First word | How long until the answer starts, for the middle computer |
| First word, slowest | The same, for the slowest 5 in 100 |
| Tokens per second | How fast the answer is written, for the middle computer |
| Answered | Finished answers out of all answers that finished or failed in 7 days |
| Full answer | From sending a question to the end of the answer, including any wait |

A model with no computers and no recent answers isn't listed.

## How They're Worked Out

Each computer has a running average for its first word and its speed. A new answer counts for 30 percent of it, so the average follows recent answers. The page shows the middle of those averages across the computers that are online.

We don't fill gaps or smooth between values. With two computers at 100 and 300 milliseconds, the middle value is 100.

## Check Them Yourself

The same totals are open to anyone, without an account:

- [/v1/slo](/v1/slo) has answered rates and full answer times.
- [/v1/stats](/v1/stats) has computers online for each model.

The page updates every minute.

## What They Don't Say

- They don't rate how good the answers are.
- They aren't the fastest a graphics card can go. These are people's own computers, often busy with something else.
- Pool computers aren't counted.
