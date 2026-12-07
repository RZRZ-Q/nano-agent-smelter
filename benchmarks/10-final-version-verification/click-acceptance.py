"""独立验收补丁，运行时通过 PYTHONPATH 选择候选 checkout。"""
import enum
import unittest

import click
from click.testing import CliRunner


class Build(enum.Enum):
    FAST_MODE = 17
    FULL_MODE = 29


def command(choice, **ctxopts):
    @click.command(context_settings=ctxopts)
    @click.argument("kind", type=choice)
    def cli(kind):
        click.echo(repr(kind))

    return cli


class Choices(unittest.TestCase):
    def test_enum_identity(self):
        self.assertIs(click.Choice(Build).convert("FAST_MODE", None, None), Build.FAST_MODE)

    def test_enum_case_sensitive(self):
        with self.assertRaises(click.BadParameter):
            click.Choice(Build).convert("fast_mode", None, None)

    def test_enum_case_insensitive(self):
        self.assertIs(click.Choice(Build, False).convert("Fast_Mode", None, None), Build.FAST_MODE)

    def test_enum_value_is_not_its_name(self):
        with self.assertRaises(click.BadParameter):
            click.Choice(Build).convert("17", None, None)

    def test_int_return_type(self):
        value = click.Choice([-3, 8]).convert("-3", None, None)
        self.assertIs(type(value), int)
        self.assertEqual(value, -3)

    def test_context_normalization(self):
        cmd = command(click.Choice(Build, False), token_normalize_func=lambda s: s.replace("-", "_"))
        result = CliRunner().invoke(cmd, ["fast-mode"])
        self.assertEqual((result.exit_code, result.output.strip()), (0, repr(Build.FAST_MODE)))

    def test_enum_default(self):
        cmd = click.Command("cmd", params=[click.Option(["--style"], type=click.Choice(Build), default=Build.FULL_MODE)],
                            callback=lambda style: click.echo(style is Build.FULL_MODE))
        result = CliRunner().invoke(cmd)
        self.assertEqual((result.exit_code, result.output.strip()), (0, "True"))

    def test_invalid_input_lists_choices(self):
        result = CliRunner().invoke(command(click.Choice(Build)), ["bad"])
        self.assertEqual(result.exit_code, 2)
        self.assertIn("FAST_MODE", result.output)
        self.assertIn("FULL_MODE", result.output)

    def test_required_help(self):
        result = CliRunner().invoke(command(click.Choice([12, 19])), ["--help"])
        self.assertEqual(result.exit_code, 0)
        self.assertIn("{12|19}", result.output)

    def test_missing_choice_message(self):
        result = CliRunner().invoke(command(click.Choice(Build)))
        self.assertEqual(result.exit_code, 2)
        self.assertIn("FAST_MODE", result.output)
        self.assertIn("FULL_MODE", result.output)

    def test_int_completion(self):
        cmd = command(click.Choice([12, 19, 27]))
        with click.Context(cmd) as ctx:
            self.assertEqual([i.value for i in cmd.params[0].type.shell_complete(ctx, cmd.params[0], "1")], ["12", "19"])

    def test_string_contract(self):
        choice = click.Choice(["Hello", "Hey", "World"], False)
        self.assertEqual(choice.convert("heLLo", None, None), "Hello")
        cmd = command(choice)
        with click.Context(cmd) as ctx:
            self.assertEqual([i.value for i in choice.shell_complete(ctx, cmd.params[0], "he")], ["Hello", "Hey"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
