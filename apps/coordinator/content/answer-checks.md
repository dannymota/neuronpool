A computer could report a large model and run a small one. Answer checks catch that.

## How It Works

1. We send a network computer a test question of our own. It looks like any other request.
2. With its answer, the computer sends numbers that show how sure the model was about each word.
3. A second computer, with a different owner and no shared pool, runs the same model on the same question and computes its own numbers for 16 words picked at random.
4. If the two sets of numbers are too far apart, the check fails.

A new network computer gets a test question every hour until it has passed 20 and been on the network for a day. After that, about 2 in 100 paid answers trigger one.

Each check goes to one checker drawn by lot, so no owner chooses which answers they judge. If no checker takes a test within an hour, it passes on the numbers alone.

Only our own test questions go to a second computer. Your requests and answers never do.

## When a Check Fails

One failed check lowers the computer's score, and we send it another test question right away. When two checkers with different owners fail the same computer within 7 days, it is removed from the network and its own earnings on hold are canceled. The owner's other computers and pools keep working.

A slow or missed answer never stops a computer. Neither does a model declining to answer.

## Computers We Can't Check

Some apps don't send the numbers. A computer that leaves them out of a test question, or sends numbers for different words than its answer, stops getting network requests, with no change to its score. It gets a new test every hour, and returns as soon as one arrives with numbers that match.

The numbers from a test question are deleted when its check ends. We don't keep them for your requests at all.

## What a Check Can't Tell You

- It covers a sample. A pass means the computer ran the model it named on that question, not on every question.
- Different graphics cards give slightly different numbers, so the check allows small differences. A model squeezed a little smaller than the one named can pass some checks and fail others.
- The full check works for computers that run llama.cpp, which is what our app uses. For other engines we check that the numbers are there and add up.
- It doesn't say whether the owner read the question. [How security works](/security/trust-levels) covers that.
- Pool answers aren't checked. Pool members choose who they trust.

## Check Other Computers

A network computer that has finished its own first day of tests can run checks and earn for each one:

```
neuronpool serve --verifier
```
