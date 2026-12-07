"""从候选源码的公开 CLI 入口验收，工作目录为候选仓库。"""
import enum
import unittest

import click
from click.testing import CliRunner


class Format(enum.Enum):
    SHORT = 13
    LONG = 27


class ChoiceCLI(unittest.TestCase):
    def invoke(self, choice, args):
        @click.command()
        @click.option("--value", type=choice, required=True)
        def cli(value):
            click.echo(repr(value))

        result = CliRunner().invoke(cli, args)
        self.assertEqual(result.exit_code, 0, repr(result.exception) + result.output)
        return result.output

    def test_enum_by_name(self):
        self.assertIn(repr(Format.SHORT), self.invoke(click.Choice(Format, case_sensitive=False), ["--value", "Short"]))

    def test_integer_callback(self):
        self.assertEqual("20", self.invoke(click.Choice([10, 20]), ["--value", "20"]).strip())

    def test_enum_help(self):
        help_text = self.invoke(click.Choice(Format), ["--help"])
        self.assertIn("SHORT", help_text)
        self.assertIn("LONG", help_text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
